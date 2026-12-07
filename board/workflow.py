"""Execution, review, and dependency scheduling. Called inside one SQLite transaction."""
import json
import os

from . import completion
from .cards import check_revision, executable, links, text
from .db import BoardError, dump, now, require, uid

AGENT_MODES = ("plan", "delegate", "batch")


def available_to_batch(task):
    return task["status"] in ("todo", "planning", "ready") and task["owner"] not in ("human", "individual")


def snapshot(s, task):
    parent = s.task(task["parent_id"]) if task["parent_id"] else None
    project = s.project(task["project_id"])
    directory = project["cwd"] or str(s.path.parent / (s.path.name + ".workspaces") / project["id"])
    return {"project": project, "cwd": directory, "task": task,
            "parent": parent, "children": s.children(task["id"])}


def predecessors(s, task):
    keys = list(task["after"])
    if task["parent_id"]:
        keys.extend(s.task(task["parent_id"])["after"])
    proofs = []
    for key in keys:
        row = s.one("""SELECT id,result,evidence,links,review_note FROM runs
                       WHERE task_id=? AND state='accepted' ORDER BY rowid DESC LIMIT 1""", key)
        if s.task(key)["status"] != "done" or row is None:
            return None
        proof = dict(row, task_id=key, links=json.loads(row["links"]))
        final = s.one("SELECT decision_id,completed_at,proof FROM completion_reviews WHERE run_id=?", row["id"])
        if final and final["completed_at"]:
            proof["completion"] = dict(final, proof=json.loads(final["proof"]))
        proofs.append(proof)
    return proofs


def new_run(s, mode, snap, batch=None):
    id = uid()
    task_id = snap["task"]["id"]
    previous = s.one("""SELECT id,result,evidence,links,review_note FROM runs
                        WHERE task_id=? AND state='rejected' ORDER BY rowid DESC LIMIT 1""", task_id)
    if previous:
        previous["links"] = json.loads(previous["links"])
    snap = dict(snap, rework=previous)
    root_id = snap["task"]["parent_id"] or task_id
    revision = s.one("""SELECT d.id,d.answer,d.context,c.run_id FROM completion_reviews c
                        JOIN runs r ON r.id=c.run_id LEFT JOIN decisions d ON d.id=c.decision_id
                        WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1""", root_id)
    if revision and revision["answer"] == completion.REVISE:
        snap["user_revision"] = {"decision_id": revision["id"], "reviewed_run": revision["run_id"],
                                 "reason": json.loads(revision["context"]).get("reason", completion.REVISE)}
    executor = provider = None
    if mode in AGENT_MODES:
        executor = batch["executor"] if batch else os.environ.get("WORKBOARD_EXECUTOR", "paseo")
        require(executor == "paseo" or os.path.isabs(executor),
                "WORKBOARD_EXECUTOR에는 실행 파일의 절대 경로를 사용하세요.", "invalid")
        provider = batch["provider"] if batch else os.environ.get("WORKBOARD_PROVIDER", "codex")
    state = "queued" if executor else "working"
    s.db.execute("""INSERT INTO runs(id,task_id,mode,state,batch_id,snapshot,executor,provider,created_at)
                    VALUES(?,?,?,?,?,?,?,?,?)""",
                 (id, task_id, mode, state, batch["id"] if batch else None,
                  dump(snap), executor, provider, now()))
    if executor:
        s.enqueue(id, id, "launch")
    return s.run(id)


def reconnect(s, run):
    if run["agent_id"] and (run["mode"] == "plan" or run["state"] in ("queued", "working")):
        s.db.execute("""INSERT INTO jobs(id,run_id,target_id,kind) VALUES(?,?,?,'reconnect')
                        ON CONFLICT(run_id,kind) DO UPDATE SET phase='send',next_at=0,error=NULL""",
                     (uid(), run["id"], run["id"]))
    return s.run(run["id"])


def execution_predecessors(s, task):
    parent_run = s.active(task["parent_id"]) if task["parent_id"] else None
    if parent_run and parent_run["mode"] == "batch":
        require(task["owner"] in ("human", "individual"), "오케스트레이터가 맡은 카드입니다.")
    proofs = predecessors(s, task)
    require(proofs is not None, "선행 카드의 검증 완료를 기다립니다.")
    return proofs


def task_detail(s, id):
    task = s.detail(id)
    allowed = not (s.project(task["project_id"])["archived_at"] or task["status"] in ("awaiting", "done") or s.active(id))
    if allowed:
        try:
            execution_predecessors(s, task)
            if not task["children"]:
                executable(task)
        except BoardError:
            allowed = False
    return dict(task, can_start_manual=allowed, can_cleanup=s.can_cleanup(task),
                completion=completion.details(s, id) if not task["parent_id"] else None)


def start(s, task_id, mode, request_id=None, expected_revision=None):
    require(mode in ("manual", *AGENT_MODES), "지원하지 않는 실행 방식입니다.", "invalid")
    task = s.task(task_id)
    require(not s.project(task["project_id"])["archived_at"], "실행하려면 프로젝트를 먼저 복원하세요.")
    intent = dump([task_id, mode, expected_revision])
    if request_id is not None:
        text(request_id, "요청 ID")
        old = s.one("SELECT * FROM requests WHERE key=?", request_id)
        if old:
            require(old["intent"] == intent, "다른 요청에 사용한 요청 ID입니다.")
            return reconnect(s, s.run(old["run_id"]))
    require(task["status"] != "awaiting", "사용자 판단 대기 중입니다.")
    if mode == "plan":
        row = s.one("SELECT id FROM runs WHERE task_id=? AND mode='plan'", task_id)
        current = s.run(row["id"]) if row else None
    else:
        current = s.active(task_id)
    handed_off = None
    if mode == "batch" and current and current["mode"] == "manual" and current["state"] == "working" and s.children(task_id):
        handed_off = current["id"]
        s.db.execute("UPDATE runs SET state='handed_off' WHERE id=?", (handed_off,))
        current = None
    if current:
        require(current["mode"] == mode, "이미 다른 방식으로 배정한 카드입니다.")
        run = reconnect(s, current)
    else:
        check_revision(task, expected_revision)
        require(task["status"] != "done", "완료한 카드입니다.")
        snap = snapshot(s, task)
        if handed_off:
            snap["handoff_from"] = handed_off
        if mode == "plan":
            require(task["status"] in ("todo", "planning", "ready"), "진행 중인 카드입니다.")
            run = new_run(s, mode, snap)
            s.status(task_id, "planning")
        else:
            snap["predecessors"] = execution_predecessors(s, task)
            if mode == "batch":
                require(snap["children"], "일괄 위임하려면 하위 카드를 먼저 만드세요.")
                s.db.execute("UPDATE tasks SET owner='batch' WHERE id=?", (task_id,))
                for child in snap["children"]:
                    if available_to_batch(child):
                        executable(child)
            else:
                if mode == "delegate":
                    require(not snap["children"], "하위 카드를 개별 위임하거나 상위 카드에서 일괄 위임하세요.")
                    require(task["owner"] != "human", "사람이 맡은 카드입니다. 담당을 먼저 해제하세요.")
                if not snap["children"]:
                    executable(task)
                owner = "human" if mode == "manual" else "individual"
                s.db.execute("UPDATE tasks SET owner=? WHERE id=?", (owner, task_id))
            run = new_run(s, mode, snap)
            s.status(task_id, "running")
            if task["parent_id"]:
                s.status(task["parent_id"], "running")
            manual_revision = mode == "manual" and "user_revision" in run["snapshot"]
            if snap["children"] and not manual_revision:
                advance(s, task_id)
    if request_id is not None:
        s.db.execute("INSERT INTO requests VALUES(?,?,?)", (request_id, intent, run["id"]))
    return s.run(run["id"])


def submit(s, id, result, evidence, result_links=None, *, actor=None):
    run = s.run(id)
    task = s.task(run["task_id"])
    require(run["mode"] in ("manual", "delegate"), "이 실행은 담당자가 결과를 제출하는 실행이 아닙니다.")
    require(actor == id if run["mode"] == "delegate" else actor is None,
            "배정받은 담당자만 결과를 제출할 수 있습니다.")
    result, evidence = text(result, "결과"), text(evidence, "검증 근거")
    urls = links([] if result_links is None else result_links)
    if run["state"] in ("review", "accepted", "rejected"):
        require((result, evidence, urls) == (run["result"], run["evidence"], run["links"]),
                "이미 다른 결과를 제출했습니다.")
        return run
    require(run["state"] in ("queued", "working"), "결과를 제출할 수 없는 상태입니다.")
    require(all(c["status"] == "done" for c in s.children(task["id"])), "하위 카드 검증이 남아 있습니다.")
    record_submission(s, id, result, evidence, urls)
    if run["batch_id"]:
        s.enqueue(id, run["batch_id"], "verify")
    return s.run(id)


def record_submission(s, id, result, evidence, urls):
    s.db.execute("""UPDATE runs SET state='review',result=?,evidence=?,links=?,submitted_at=?
                    WHERE id=?""", (result, evidence, dump(urls), now(), id))
    s.db.execute("UPDATE tasks SET status='review' WHERE id=(SELECT task_id FROM runs WHERE id=?)", (id,))


def review(s, id, decision, note, kind=None, targets=None, po_chat_url=None, prior_decision=None, *, actor=None):
    run = s.run(id)
    planner = actor and s.run(actor)
    task = s.task(run["task_id"])
    reviewing_po = (planner and planner["mode"] == "plan" and not run["batch_id"]
                    and planner["task_id"] in (task["id"], task["parent_id"]))
    require(actor == run["batch_id"] or reviewing_po, "이 결과를 맡긴 주체가 검증해야 합니다.")
    require(decision in ("accept", "reject"), "검토 결과는 accept 또는 reject여야 합니다.", "invalid")
    note = text(note, "검증 근거 또는 반려 사유")
    state = "accepted" if decision == "accept" else "rejected"
    if any(value is not None for value in (kind, targets, po_chat_url, prior_decision)):
        require(not task["parent_id"] and decision == "accept" and kind,
                "전체 검수 수락 시 완료 기준과 대상을 함께 지정하세요.")
    if run["state"] == state and run["review_note"] == note:
        if kind:
            completion.prepare(s, id, kind, targets=targets, po_chat_url=po_chat_url, prior_decision=prior_decision)
        return run
    require(run["state"] == "review", "아직 결과 검토 단계가 아닙니다.")
    require(all(c["status"] == "done" for c in s.children(task["id"])), "하위 카드 검증이 남아 있습니다.")
    s.db.execute("UPDATE runs SET state=?,review_note=?,reviewed_at=? WHERE id=?", (state, note, now(), id))
    s.db.execute("UPDATE jobs SET phase='done',error=NULL WHERE run_id=? AND kind='verify'", (id,))
    if decision == "accept":
        if not task["parent_id"]:
            check_revision(task, run["snapshot"]["task"]["revision"])
        s.db.execute("INSERT INTO completion_reviews(run_id) VALUES(?)", (id,))
        s.status(task["id"], "done" if task["parent_id"] else "awaiting")
        if not task["parent_id"] and (kind or task["completion_kind"] == "result"):
            completion.prepare(s, id, kind or "result", targets=targets,
                               po_chat_url=po_chat_url, prior_decision=prior_decision)
    else:
        s.status(task["id"], "ready")
    if task["parent_id"]:
        advance(s, task["parent_id"])
    return s.run(id)


def advance(s, parent_id):
    """Release eligible siblings and gather verified evidence for the user's final decision."""
    children = s.children(parent_id)
    if not children or s.task(parent_id)["status"] in ("awaiting", "done"):
        return
    root = s.active(parent_id)
    if all(c["status"] == "done" for c in children):
        if root is None:
            root = new_run(s, "aggregate", snapshot(s, s.task(parent_id)))
        if root["state"] in ("queued", "working"):
            results, evidence, urls = [], [], []
            for child in children:
                accepted = s.one("""SELECT id FROM runs WHERE task_id=? AND state='accepted'
                                    ORDER BY rowid DESC LIMIT 1""", child["id"])
                run = s.run(accepted["id"])
                results.append(f"{child['title']} · {run['result']}")
                evidence.append(f"{run['id']} · {run['evidence']}\n검증 · {run['review_note']}")
                urls.extend(run["links"])
            record_submission(s, root["id"], "\n".join(results), "\n".join(evidence), list(dict.fromkeys(urls)))
        return
    if not root or root["mode"] != "batch":
        return
    frozen = root["snapshot"]
    by_id = {t["id"]: t for t in frozen["children"]}
    for task in children:
        if not available_to_batch(task):
            continue
        proofs = predecessors(s, task)
        if proofs is None:
            continue
        snap = {"task": by_id[task["id"]], "project": frozen["project"], "cwd": frozen["cwd"], "parent": frozen["task"],
                "children": [], "predecessors": proofs}
        new_run(s, "delegate", snap, batch=root)
        s.db.execute("UPDATE tasks SET status='running',owner='batch' WHERE id=?", (task["id"],))
