"""User decisions attached to one accepted run and its reviewed destinations."""
import json

from . import auto_cleanup, decisions, integration
from .db import BoardError, dump, now, require

CONFIRM, DIRECT, PR, REVISE, HOLD = "결과 확인·완료", "직접 병합", "PR 생성", "수정 요청", "보류"
SCHEMA = """CREATE TABLE IF NOT EXISTS completion_reviews (
    run_id TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
    decision_id TEXT REFERENCES decisions, proof TEXT, error TEXT, pr_urls TEXT, completed_at TEXT
)"""


# Kept outside the versioned schema so long-running sessions on the previous build keep working.
REVISIONS = """CREATE TABLE IF NOT EXISTS reviewed_revisions (
    run_id TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE, revision INTEGER NOT NULL
)"""


def reviewed_revision(s, run):
    """The card revision the PO accepted the result against. Defaults to the revision the run started with."""
    if s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_revisions'"):
        row = s.one("SELECT revision FROM reviewed_revisions WHERE run_id=?", run["id"])
        if row:
            return row["revision"]
    return run["snapshot"]["task"]["revision"]


def record_reviewed_revision(s, run, revision):
    s.db.execute(REVISIONS)
    s.db.execute("INSERT OR REPLACE INTO reviewed_revisions VALUES(?,?)", (run["id"], revision))


def latest(s, task_id):
    return s.one("""SELECT c.* FROM completion_reviews c JOIN runs r ON r.id=c.run_id
                    WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1""", task_id)


def current(s, run_id):
    run = s.run(run_id)
    task = s.task(run["task_id"])
    row = latest(s, task["id"])
    require(row and row["run_id"] == run_id and not task["parent_id"] and run["state"] == "accepted",
            "검수한 전체 결과의 실행을 지정하세요.")
    require(task["revision"] == reviewed_revision(s, run),
            f"검수한 카드 판본({reviewed_revision(s, run)}) 이후 카드가 바뀌었습니다(현재 {task['revision']}).")
    return run, task, row


def details(s, task_id):
    row = latest(s, task_id)
    if row:
        row["decision"] = decisions.show(s, row["decision_id"]) if row["decision_id"] else None
        for key in ("proof", "pr_urls"):
            row[key] = json.loads(row[key]) if row[key] else None
    return row


def prepare(s, id, kind, targets=None, target_lines=None, po_chat_url=None, prior_decision=None, replaces=None):
    run, task, row = current(s, id)
    require(kind in ("result", "development"), "결과 확인 또는 개발 반영 기준을 지정하세요.")
    require(not task["completion_kind"] or kind == task["completion_kind"], "기획에서 정한 완료 기준을 사용하세요.")
    if target_lines:
        require(not targets, "반영 대상 입력 방식 하나를 선택하세요.")
        targets = []
        for line in target_lines.splitlines():
            if line.strip():
                parts = [part.strip() for part in line.split("|")]
                require(len(parts) == 4, "대상 한 줄에 저장소 | 출발 브랜치 | 검수 커밋 | 대상 브랜치를 입력하세요.")
                targets.append(dict(zip(integration.FIELDS, parts)))
    require(kind == "development" or not targets, "결과 확인에는 병합 대상을 지정할 수 없습니다.")
    destinations = integration.targets(targets) if kind == "development" else []
    plan = s.one("SELECT chat_url FROM runs WHERE task_id=? AND mode='plan'", task["id"])
    planner = (plan or {}).get("chat_url") or ""
    require(not planner or not po_chat_url or planner == po_chat_url, "이 카드의 담당 PO 대화를 지정하세요.")
    po = po_chat_url or planner
    scope = {"kind": kind, "targets": destinations}
    old = decisions.show(s, row["decision_id"]) if row["decision_id"] else None
    if old and old["context"].get("completion") == scope and old["po_chat_url"] == po:
        require(not prior_decision or prior_decision == old["id"], "같은 범위에 이미 연결된 결정이 있습니다.")
        return old
    require(task["status"] == "awaiting", "사용자 판단 대기 단계에서 요청하세요.")
    require((old and replaces == old["id"]) or (not old and not replaces), "교체할 현재 결정 ID를 지정하세요.")
    require(not old or old["answer"] != HOLD, "보류한 요청은 사용자가 먼저 재개해야 합니다.")
    return question(s, run, task, scope, po, row["decision_id"], prior_decision)


def question(s, run, task, scope, po, previous, prior=None):
    dev = scope["kind"] == "development"
    options = ([DIRECT, PR] if dev else [CONFIRM]) + [REVISE, HOLD]
    summary = [f"{task['title']} · 판본 {task['revision']} · 실행 {run['id']}", "지시 " + task["instruction"],
               "인수조건 " + task["acceptance"], "결과 " + run["result"], "검증 " + run["evidence"],
               "PO 검수 " + run["review_note"], *task["links"], *run["links"]]
    target_lines = [f"{t['repository']} · {t['source_branch']} @ {t['commit']} → {t['branch']}" for t in scope["targets"]]
    impact = "\n".join([*summary, *target_lines, *(["담당 PO " + po] if po else [])])
    title = "검수한 변경을 어떤 방식으로 반영할까요?" if dev else "검수한 결과로 업무를 완료할까요?"
    recommendation = ("직접 병합 또는 PR 생성을 선택하세요. PR은 실제 병합과 대상 브랜치 반영 후 완료됩니다."
                      if dev else "지시와 결과를 대조한 뒤 결과 확인·완료를 선택하세요.")

    def matches(item):
        ctx = item["context"]
        if ctx.get("reviewed_run") and ctx["reviewed_run"] != run["id"]:
            return False
        pinned = ctx["run_id"] == run["id"]
        # An earlier planning decision can identify the exact development output by SHA and scope.
        same_output = dev and all(line in item["impact"].splitlines() for line in summary[1:4])
        specified = [line for line in item["impact"].splitlines() if " @ " in line and " → " in line]
        choices_match = (item["answer"] in options if item["answered_at"]
                         else set(item["options"]) == set(options))
        return (ctx["task_id"] == task["id"] and ctx["task_revision"] == task["revision"]
                and (pinned or same_output) and item["po_chat_url"] == po and not ctx.get("superseded_by")
                and choices_match
                and (not dev or (specified == target_lines and (DIRECT in item["options"] or PR in item["options"])))
                and (dev or item["question"] == title or (pinned and item["answer"] == CONFIRM)))

    candidate = None
    if prior:
        candidate = decisions.show(s, prior)
        require(not previous and matches(candidate), "이 결정의 목적·검수 결과·대상을 확인할 수 없습니다.")
    elif not previous:
        rows = s.rows("""SELECT * FROM decisions WHERE json_extract(context,'$.task_id')=?
                         AND po_chat_url=? ORDER BY rowid DESC""", task["id"], po)
        candidates = [item for row in rows if matches(item := decisions.record(row))]
        require(len(candidates) <= 1, "같은 범위의 기존 결정 중 적용할 prior_decision을 지정하세요.")
        candidate = next(iter(candidates), None)
    decision = candidate or decisions.register(s, f"completion:{run['id']}:{previous or 'initial'}", task["id"],
                                               title, impact, options, recommendation, po, run["id"], local=not po)
    context = dict(decision["context"], completion=scope, reviewed_run=run["id"], review_summary=impact)
    if previous:
        prior_context = decisions.show(s, previous)["context"]
        s.db.execute("UPDATE decisions SET context=? WHERE id=?",
                     (dump(dict(prior_context, superseded_by=decision["id"])), previous))
    s.db.execute("UPDATE decisions SET context=? WHERE id=?", (dump(context), decision["id"]))
    s.db.execute("""UPDATE completion_reviews SET decision_id=?,proof=NULL,error=NULL,pr_urls=NULL
                    WHERE run_id=?""", (decision["id"], run["id"]))
    if decision["answer"]:
        apply_answer(s, decisions.show(s, decision["id"]))
    return decisions.show(s, decision["id"])


def apply_answer(s, decision):
    if "completion" not in decision["context"]:
        return
    run, task, row = current(s, decision["context"]["reviewed_run"])
    require(task["status"] == "awaiting" and decision["id"] == row["decision_id"], "교체된 결정입니다.")
    choice = decision["answer"]
    options = (DIRECT, PR, REVISE, HOLD) if decision["context"]["completion"]["kind"] == "development" else (CONFIRM, REVISE, HOLD)
    require(choice in options, "업무 완료 결정은 등록된 선택지로 답하세요.")
    if choice == CONFIRM:
        finish(s, run, task, {"confirmation": decision["id"]})
    elif choice == REVISE:
        s.status(task["id"], "ready")


def finish(s, run, task, proof):
    s.db.execute("UPDATE completion_reviews SET completed_at=?,proof=?,error=NULL WHERE run_id=?",
                 (now(), dump(proof), run["id"]))
    s.status(task["id"], "done")
    auto_cleanup.enqueue(s, run, task, proof)


def resume(s, id):
    decision = decisions.show(s, id)
    ctx = decision["context"]
    require("completion" in ctx and decision["answer"] == HOLD, "보류한 완료 결정만 재개할 수 있습니다.")
    run, task, row = current(s, ctx["reviewed_run"])
    require(task["status"] == "awaiting", "판단 대기 중인 카드에서 재개하세요.")
    if row["decision_id"] != id:
        child = s.one("SELECT id FROM decisions WHERE request_id=?", f"completion:{run['id']}:{id}")
        require(child and child["id"] == row["decision_id"], "현재 결정이 바뀌었습니다.")
        return decisions.show(s, child["id"])
    return question(s, run, task, ctx["completion"], decision["po_chat_url"], id)


def verification(s, id):
    decision = decisions.show(s, id)
    ctx = decision["context"]
    require(ctx.get("completion", {}).get("kind") == "development" and decision["answer"] in (DIRECT, PR),
            "사용자가 병합 방식을 결정해야 합니다.")
    run, task, row = current(s, ctx["reviewed_run"])
    require(row["decision_id"] == id and task["status"] in ("awaiting", "done"), "현재 검수 결과의 결정을 지정하세요.")
    return decision, run, task, row


def verify(s, id, pr_urls=None):
    # Do network I/O without a SQLite writer lock. Recheck the decision before saving the observation.
    with s.transaction(write=False):
        decision, run, task, row = verification(s, id)
        if row["completed_at"]:
            return details(s, task["id"])
        targets = decision["context"]["completion"]["targets"]
        urls = pr_urls if pr_urls is not None else json.loads(row["pr_urls"] or "[]")
        if decision["answer"] == PR:
            require(len(urls) == len(targets) and all(urls), "대상 순서대로 각 PR URL을 입력하세요.")
        else:
            require(not urls, "직접 병합 결정에는 PR을 지정할 수 없습니다.")
    proof = []
    error = None
    try:
        for index, target in enumerate(targets):
            proof.append(integration.verify(target, urls[index] if urls else None))
    except (BoardError, KeyError, TypeError, ValueError) as failure:
        error = f"{target['repository']} {target['branch']} · {failure} · 대상과 병합 상태를 확인한 후 다시 조회하세요."
    with s.transaction():
        _, run, task, row = verification(s, id)
        if not row["completed_at"]:
            s.db.execute("UPDATE completion_reviews SET proof=?,error=?,pr_urls=? WHERE run_id=?",
                         (dump(proof), error, dump(urls), run["id"]))
            if not error:
                finish(s, run, task, proof)
        return details(s, task["id"])


def rework_children(s, id, child_ids):
    """Reopen only selected child results and siblings that consumed them."""
    decision = decisions.show(s, id)
    ctx = decision["context"]
    require("completion" in ctx and decision["answer"] == REVISE, "수정 요청 결정을 지정하세요.")
    root = s.task(ctx["task_id"])
    prior = latest(s, root["id"])
    require(prior and prior["decision_id"] == id and root["status"] == "ready" and not s.active(root["id"]),
            "다음 실행 전에 보완할 하위 카드를 지정하세요.")
    children = s.children(root["id"])
    selected = set(child_ids)
    require(selected and selected <= {c["id"] for c in children}, "이 카드의 하위 결과를 선택하세요.")
    for child in children:
        require(not s.active(child["id"]), "하위 보완 실행이 이미 시작됐습니다.")
    while True:
        consumers = {c["id"] for c in children if selected.intersection(c["after"])}
        if consumers <= selected:
            break
        selected.update(consumers)
    for child_id in selected:
        s.status(child_id, "ready")
    return [c["id"] for c in children if c["id"] in selected]
