"""Remove board records in the caller's write transaction. Linked files and chats live elsewhere."""
from . import cards, sessions, workflow
from .db import require


def _delete_cards(s, selection, id):
    # The two callers supply fixed SELECTs. One bound ID covers a subtree or an entire project.
    params = {"id": id}
    runs = f"SELECT id FROM runs WHERE task_id IN ({selection})"
    jobs = f"SELECT id FROM jobs WHERE run_id IN ({runs}) OR target_id IN ({runs})"

    # In v1 the worker creates this table on its first external delivery.
    if s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'"):
        s.db.execute(f"DELETE FROM deliveries WHERE job_id IN ({jobs})", params)
    s.db.execute(f"DELETE FROM jobs WHERE id IN ({jobs})", params)
    s.db.execute(f"DELETE FROM requests WHERE run_id IN ({runs})", params)
    s.db.execute(f"DELETE FROM runs WHERE id IN ({runs})", params)

    # Removing a predecessor changes the surviving card's editable dependency revision.
    s.db.execute(f"""UPDATE tasks SET revision=revision+1 WHERE id NOT IN ({selection}) AND id IN
                     (SELECT task_id FROM dependencies WHERE predecessor IN ({selection}))""", params)
    s.db.execute(f"DELETE FROM dependencies WHERE task_id IN ({selection}) OR predecessor IN ({selection})", params)
    return s.db.execute(f"DELETE FROM tasks WHERE id IN ({selection})", params).rowcount


def project_delete(s, id):
    s.project(id)
    count = _delete_cards(s, "SELECT id FROM tasks WHERE project_id=:id", id)
    s.db.execute("DELETE FROM projects WHERE id=?", (id,))
    return {"id": id, "deleted_cards": count}


def _reconcile_parent(s, parent, previous_run):
    # A parent execution owns a fixed set of children. Keep its snapshot and
    # every surviving child's original assignee/verifier, even on a scope change.
    if previous_run:
        run_id = previous_run["id"]
        s.db.execute("UPDATE runs SET state='scope_changed' WHERE id=?", (run_id,))
        s.db.execute("UPDATE tasks SET owner=NULL WHERE id=?", (parent,))
        needs_verifier = s.one("""SELECT 1 FROM runs WHERE batch_id=?
                                  AND state IN ('queued','working','review')""", run_id)
        if not needs_verifier:
            s.db.execute("UPDATE jobs SET phase='done',error=NULL WHERE target_id=?", (run_id,))

    children = s.children(parent)
    if children and all(child["status"] == "done" for child in children):
        workflow.advance(s, parent)
    elif any(child["status"] in ("running", "review", "done") for child in children):
        s.status(parent, "running")
    else:
        planner = s.one("SELECT id FROM runs WHERE task_id=? AND mode='plan'", parent)
        s.status(parent, "planning" if planner else "todo")


def task_delete(s, id, expected_revision=None):
    task = s.task(id)
    cards.check_revision(task, expected_revision)
    parent = task["parent_id"]
    if parent:
        require(s.task(parent)["status"] != "awaiting", "상위 카드가 사용자 판단 대기 중입니다.")
    require(not s.one("""SELECT 1 FROM dependencies d JOIN tasks t ON t.id=d.task_id
                         WHERE d.predecessor=? AND t.status='awaiting'""", id),
            "후속 카드의 사용자 판단이 끝난 뒤 선행을 변경하세요.")
    root = s.active(parent) if parent else None
    count = _delete_cards(s, "SELECT id FROM tasks WHERE id=:id OR parent_id=:id", id)
    if parent and not sessions.family(s, s.task(parent)) and (root or s.task(parent)["status"] == "running"):
        _reconcile_parent(s, parent, root)
    return {"id": id, "deleted_cards": count}
