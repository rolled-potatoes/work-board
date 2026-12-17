"""Execution, review, and dependency scheduling. Called inside one SQLite transaction."""
import json
import os
from pathlib import Path

from . import completion, models, po, sessions
from .cards import check_revision, executable, links, text
from .db import BoardError, dump, now, require, uid

AGENT_MODES = ("plan", "delegate", "batch")


def available_to_batch(task):
    return task["status"] in ("todo", "planning", "ready") and task["owner"] not in ("human", "individual")


def snapshot(s, task):
    parent = s.task(task["parent_id"]) if task["parent_id"] else None
    project = s.project(task["project_id"])
    directory = models.project_cwd(s, project)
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
        # A card takes a main session only after its runs, so the session result is the newer one.
        before = s.task(key)
        if before["status"] == "done" and (sessions.used(s, key) or (row is None and sessions.family(s, before))):
            proofs.append(dict(sessions.proof(s, key), task_id=key))
            continue
        if s.task(key)["status"] != "done" or row is None:
            return None
        proof = dict(row, task_id=key, links=json.loads(row["links"]))
        final = s.one("SELECT decision_id,completed_at,proof FROM completion_reviews WHERE run_id=?", row["id"])
        if final and final["completed_at"]:
            proof["completion"] = dict(final, proof=json.loads(final["proof"]))
        proofs.append(proof)
    return proofs


def prepare_models(s, mode, snap, assignment=None):
    task = snap["task"]
    settings = models.policy(s)
    if mode == "plan":
        purpose = "planning" if task["grade"] and not assignment else "assignment"
        chosen = models.resolve(s, task, purpose, settings, first=True, secretary=assignment)
        snap["selection_turn"] = not task["grade"] or (
            not assignment and chosen["selector"] == "Workboard" and len(settings["cells"][chosen["cell"]]) > 1)
        if assignment:
            snap["assignment"] = assignment
    elif mode == "batch":
        chosen = models.resolve(s, task, "batch", settings)
        snap["child_models"] = {child["id"]: {
            "model_selection": models.resolve(s, child, "worker", settings),
            "review_selection": models.resolve(s, child, "batchReview", settings, task),
        } for child in snap["children"] if available_to_batch(child)}
    else:
        chosen = models.resolve(s, task, "worker", settings)
        planner = s.one("""SELECT id FROM runs WHERE mode='plan' AND task_id IN (?,?)
                           AND chat_url IS NOT NULL ORDER BY task_id=? DESC LIMIT 1""",
                        task["id"], task["parent_id"], task["id"])
        if planner and snap.get("reviewer") != "human":
            snap["review_run"] = planner["id"]
            snap["review_selection"] = models.resolve(s, task, "review", settings)
    snap["model_selection"] = chosen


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
        if not batch and "model_selection" not in snap:
            prepare_models(s, mode, snap)
        if executor == "paseo":
            home = os.environ.get("WORKBOARD_PASEO_HOME") or os.environ.get("PASEO_HOME")
            snap["executor_home"] = (batch["snapshot"].get("executor_home") if batch else None) or str(
                Path(home or Path.home() / ".paseo").resolve())
        selected = snap.get("model_selection")
        provider = selected["selected"].rsplit("@", 1)[0] if selected else batch["provider"]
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
    from .auto_cleanup import summary
    task = s.detail(id)
    allowed = not (s.project(task["project_id"])["archived_at"] or task["status"] in ("awaiting", "done") or s.active(id) or sessions.family(s, task))
    if allowed:
        try:
            execution_predecessors(s, task)
            if not task["children"]:
                executable(task)
        except BoardError:
            allowed = False
    retry_wait = (task["owner"] == "batch" and task["status"] == "ready" and
                  any(run["state"] == "rejected" and run["batch_id"] for run in task["runs"]))
    summaries = po.summaries(s, task["project_id"])
    flows = sessions.summaries(s, task["project_id"])
    task["children"] = [dict(child, assigned_po=summaries[child["id"]], flow=flows.get(child["id"])) for child in task["children"]]
    return dict(task, assigned_po=summaries[id], flow=sessions.detail(s, task, flows.get(id)),
                session_family=sessions.family(s, task), waiting_for_model=retry_wait, can_start_manual=allowed, can_cleanup=s.can_cleanup(task),
                cleanup_resources=summary(s, id),
                completion=completion.details(s, id) if not task["parent_id"] else None)


def selection_context(s, task):
    return {"revision": task["revision"], "policy": models.policy(s)["revision"],
            "children": {child["id"]: child["revision"] for child in s.children(task["id"])}}


def start(s, task_id, mode, request_id=None, expected_revision=None, reviewer=None, *, assignment=None):
    require(reviewer is None or (mode == "delegate" and reviewer == "human"), "개별 위임에서만 사람 검수를 지정할 수 있습니다.")
    if mode not in ("delegate", "batch"):
        return start_now(s, task_id, mode, request_id, expected_revision, assignment=assignment)
    task = s.task(task_id)
    key = request_id or f"models:{mode}:{task_id}:{task['revision']}"
    waiting = s.one("SELECT * FROM model_waits WHERE request_id=?", key)
    if waiting:
        require(waiting["task_id"] == task_id and waiting["mode"] == mode, "이미 사용한 요청 ID입니다.")
        require(waiting["reviewer"] == reviewer and waiting["expected_revision"] == expected_revision, "다른 판본에 사용한 요청 ID입니다.")
        check_revision(task, expected_revision)
        require(json.loads(waiting["context"]) == selection_context(s, task),
                "모델 선택 대기 중 설정 또는 카드가 변경됐습니다. 새 요청으로 시작하세요.")
    s.db.execute("SAVEPOINT attempt_assignment")
    try:
        run = start_now(s, task_id, mode, request_id, expected_revision, reviewer=reviewer)
    except BoardError as exc:
        s.db.execute("ROLLBACK TO attempt_assignment")
        if exc.code != "choice_required":
            raise
        if not waiting:
            planner = s.one("""SELECT id FROM runs WHERE mode='plan' AND task_id IN (?,?)
                               AND chat_url IS NOT NULL ORDER BY task_id=? DESC LIMIT 1""",
                            task_id, task["parent_id"], task_id)
            require(planner, str(exc), "choice_required")
            planner = s.run(planner["id"])
            original = planner["snapshot"].get("model_selection")
            latest = s.one("""SELECT selection FROM model_messages m JOIN jobs j ON j.id=m.job_id
                              WHERE j.target_id=? AND (j.kind LIKE 'planning:%' OR j.kind LIKE 'assignment:%')
                              ORDER BY j.rowid DESC LIMIT 1""", planner["id"])
            selected = json.loads(latest["selection"]) if latest else original
            require(selected, "담당 PO에게 모델 조합을 지정해 기획을 다시 배정하세요.")
            prompt = (f"카드 {task_id}의 {mode} 배정에 필요한 후보를 선택하세요. task_show와 board_modelPolicy를 "
                      "조회하고 task_chooseModel에 카드·정책 판본과 한 문장 근거를 보내세요. 개별은 worker·review, "
                      "배치는 부모 batch와 위임할 자식 각각의 worker·batchReview입니다. 후보가 여러 개인 칸을 "
                      "모두 저장하면 보드가 원래 요청을 재개합니다. 별도 배정을 시작하지 마세요.")
            job = models.queue_turn(s, planner, planner, "select:" + key, selected, prompt)
            s.db.execute("INSERT INTO model_waits VALUES(?,?,?,?,?,?,?,?)",
                         (key, task_id, mode, expected_revision, reviewer, dump(selection_context(s, task)), planner["id"], job))
        return {"pending_choice": True, "request_id": key, "message": "담당 PO에게 모델 선택을 요청했습니다."}
    else:
        if waiting:
            s.db.execute("DELETE FROM model_waits WHERE request_id=?", (key,))
        return run
    finally:
        s.db.execute("RELEASE attempt_assignment")


def resume_selected(s, planner_id):
    for waiting in s.rows("SELECT * FROM model_waits WHERE planner_id=?", planner_id):
        task = s.task(waiting["task_id"])
        context = json.loads(waiting["context"])
        if context == selection_context(s, task) and not s.project(task["project_id"])["archived_at"]:
            start(s, task["id"], waiting["mode"], waiting["request_id"], waiting["expected_revision"], waiting["reviewer"])


def start_now(s, task_id, mode, request_id=None, expected_revision=None, *, assignment=None, reviewer=None):
    require(mode in ("manual", *AGENT_MODES), "지원하지 않는 실행 방식입니다.", "invalid")
    task = s.task(task_id)
    require(not s.project(task["project_id"])["archived_at"], "실행하려면 프로젝트를 먼저 복원하세요.")
    intent = dump([task_id, mode, expected_revision] + ([assignment] if assignment else []) + ([reviewer] if reviewer else []))
    if request_id is not None:
        text(request_id, "요청 ID")
        old = s.one("SELECT * FROM requests WHERE key=?", request_id)
        if old:
            require(old["intent"] == intent, "다른 요청에 사용한 요청 ID입니다.")
            return reconnect(s, s.run(old["run_id"]))
    sessions.require_legacy(s, task)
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
        if assignment:
            check_revision(task, expected_revision)
            require(current["chat_url"] and assignment.get("po_chat_url", current["chat_url"]) == current["chat_url"],
                    "기존 PO 주소를 확인하세요.")
            context = snapshot(s, task)
            prepare_models(s, "plan", context, assignment)
            from .worker import launch_prompt
            job = models.queue_turn(s, current, current, "assignment:" + request_id, context["model_selection"],
                                    launch_prompt(dict(current, snapshot=context)))
            s.db.execute("INSERT INTO po_assignments VALUES(?,?)", (job, dump(assignment)))
            run = current
        else:
            run = reconnect(s, current)
    else:
        check_revision(task, expected_revision)
        require(task["status"] != "done", "완료한 카드입니다.")
        snap = snapshot(s, task)
        if reviewer:
            snap["reviewer"] = reviewer
        if handed_off:
            snap["handoff_from"] = handed_off
        if mode == "plan":
            require(task["status"] in ("todo", "planning", "ready"), "진행 중인 카드입니다.")
            prepare_models(s, mode, snap, assignment)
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
    elif run["snapshot"].get("review_run"):
        planner = s.run(run["snapshot"]["review_run"])
        models.queue_turn(s, run, planner, "individualReview", run["snapshot"]["review_selection"],
                          f"개별 실행 {id}의 결과를 run_show로 조회해 검수하고 run_review로 판정을 저장하세요.")
    return s.run(id)


def record_submission(s, id, result, evidence, urls):
    s.db.execute("""UPDATE runs SET state='review',result=?,evidence=?,links=?,submitted_at=?
                    WHERE id=?""", (result, evidence, dump(urls), now(), id))
    s.db.execute("UPDATE tasks SET status='review' WHERE id=(SELECT task_id FROM runs WHERE id=?)", (id,))


def review(s, id, decision, note, kind=None, targets=None, po_chat_url=None, prior_decision=None,
           reviewed_revision=None, *, actor=None):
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
            check_reviewed_revision(s, run, task, reviewed_revision)
        s.db.execute("INSERT INTO completion_reviews(run_id) VALUES(?)", (id,))
        s.status(task["id"], "done" if task["parent_id"] else "awaiting")
        if not task["parent_id"] and (kind or task["completion_kind"] == "result"):
            completion.prepare(s, id, kind or "result", targets=targets,
                               po_chat_url=po_chat_url, prior_decision=prior_decision)
    else:
        s.db.execute("DELETE FROM model_choices WHERE task_id=?", (task["id"],))
        s.status(task["id"], "ready")
    if task["parent_id"]:
        advance(s, task["parent_id"])
    return s.run(id)


def check_reviewed_revision(s, run, task, reviewed):
    """Accepting a result made for an earlier card revision needs the PO to name the revision it checked."""
    started = run["snapshot"]["task"]["revision"]
    if reviewed is None:
        require(task["revision"] == started,
                f"이 결과는 카드 판본 {started}으로 실행됐고 현재 판본은 {task['revision']}입니다. "
                f"바뀐 내용까지 대조해 검수했다면 reviewed_revision={task['revision']}을 지정하세요.", "stale_revision")
        return
    require(reviewed >= started, f"실행 시작 판본({started}) 이후의 판본을 지정하세요.", "invalid")
    check_revision(task, reviewed)
    if reviewed != started:
        completion.record_reviewed_revision(s, run, reviewed)


def advance(s, parent_id):
    """Release eligible siblings and gather verified evidence for the user's final decision."""
    children = s.children(parent_id)
    parent = s.task(parent_id)
    # The user finishes a parent whose children have main sessions. It gets no verification run.
    if not children or parent["status"] in ("awaiting", "done") or sessions.family(s, parent):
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
        if "child_models" in frozen and task["id"] not in frozen["child_models"]:
            continue
        snap.update(frozen.get("child_models", {}).get(task["id"], {}))
        rejected = s.one("""SELECT id FROM runs WHERE batch_id=? AND task_id=? AND state='rejected'
                            ORDER BY rowid DESC LIMIT 1""", root["id"], task["id"])
        if rejected and "child_models" in frozen:
            parent = s.task(parent_id)
            settings = models.policy(s)
            try:
                snap.update(task=task, parent=parent,
                            model_selection=models.resolve(s, task, "worker", settings),
                            review_selection=models.resolve(s, task, "batchReview", settings, parent))
            except BoardError as exc:
                if exc.code != "choice_required":
                    raise
                planner = s.one("""SELECT id FROM runs WHERE mode='plan' AND task_id IN (?,?)
                                   AND chat_url IS NOT NULL ORDER BY task_id=? DESC LIMIT 1""",
                                task["id"], parent_id, task["id"])
                if planner:
                    po = s.run(planner["id"])
                    if po["snapshot"].get("model_selection"):
                        models.queue_turn(s, s.run(rejected["id"]), po,
                                          f"reworkChoice:{task['revision']}:{settings['revision']}",
                                          po["snapshot"]["model_selection"],
                                          f"반려 후 새 배정입니다. 카드 {task['id']}의 최신 worker·batchReview 후보를 "
                                          "확인하고 복수 후보의 선택과 이유를 task_chooseModel로 기록하세요.")
                continue
        new_run(s, "delegate", snap, batch=root)
        s.db.execute("UPDATE tasks SET status='running',owner='batch' WHERE id=?", (task["id"],))
