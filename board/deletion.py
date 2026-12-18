"""Remove board records in the caller's write transaction. Linked files and chats live elsewhere."""
from . import cards, decisions


def _delete_cards(s, selection, id):
    # The two callers supply fixed SELECTs. One bound ID covers a subtree or an entire project.
    params = {"id": id}
    # Questions outlive their cards. Close the open ones so nothing reaches the sessions.
    decisions.close_open(s, [row[0] for row in s.db.execute(selection, params)], "카드 삭제")
    runs = f"SELECT id FROM runs WHERE task_id IN ({selection})"
    jobs = f"SELECT id FROM jobs WHERE run_id IN ({runs}) OR target_id IN ({runs})"

    # The earliest build created this table on its first external delivery.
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


def task_delete(s, id, expected_revision=None):
    cards.check_revision(s.task(id), expected_revision)
    return {"id": id, "deleted_cards": _delete_cards(s, "SELECT id FROM tasks WHERE id=:id OR parent_id=:id", id)}
