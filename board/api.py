"""The operation catalog is shared by the CLI, MCP, and both boards."""
import os

from . import cards, cleanup, completion, decisions, deletion, workflow
from .db import BoardError, now, require
from .integration import FIELDS as TARGET_FIELDS


def projects(s, status="active"):
    require(status in ENUMS["status"], "프로젝트 목록 구분을 확인하세요.", "invalid")
    rows = s.db.execute("SELECT id FROM projects WHERE (archived_at IS NOT NULL)=? ORDER BY rowid",
                        (status == "archived",))
    return [s.project(row[0]) for row in rows]


def archive(s, id):
    s.db.execute("UPDATE projects SET archived_at=COALESCE(archived_at, ?) WHERE id=?", (now(), id))
    return s.project(id)


def restore(s, id):
    s.db.execute("UPDATE projects SET archived_at=NULL WHERE id=?", (id,))
    return s.project(id)


def tasks(s, project_id):
    s.project(project_id)
    return s.tasks(project_id)


def runs(s, task_id):
    s.task(task_id)
    return s.history(task_id)


def resume(s, id):
    run = s.run(id)
    s.db.execute("""UPDATE jobs SET next_at=0 WHERE phase!='done'
                    AND (run_id=? OR target_id=?)""", (id, id))
    return workflow.reconnect(s, run)


# Positional parameters, optional parameters, implementation.
OPERATIONS = {
    "project.list": ((), ("status",), projects),
    "project.archive": (("id",), (), archive),
    "project.restore": (("id",), (), restore),
    "project.create": (("title",), ("cwd", "work_paths"), cards.project_create),
    "project.show": (("id",), (), lambda s, id: s.project(id)),
    "project.delete": (("id",), (), deletion.project_delete),
    "project.edit": (("id",), ("title", "cwd", "work_paths"), cards.project_edit),
    "task.list": (("project_id",), (), tasks),
    "task.show": (("id",), (), workflow.task_detail),
    "task.create": (("project_id", "title"), ("parent_id", *cards.FIELDS[1:]), cards.task_create),
    "task.cleanupPreview": (("id",), (), cleanup.candidates),
    "task.cleanup": (("id",), ("worktrees",), cleanup.cleanup),
    "task.delete": (("id",), ("expected_revision",), deletion.task_delete),
    "task.edit": (("id",), (*cards.FIELDS, "expected_revision"), cards.task_edit),
    "task.depend": (("id", "after"), ("expected_revision",), cards.task_depend),
    "task.assign": (("id", "owner"), (), cards.task_assign),
    "task.ready": (("id",), (), cards.task_ready),
    "run.start": (("task_id", "mode"), ("request_id", "expected_revision"), workflow.start),
    "run.show": (("id",), (), lambda s, id: s.run(id)),
    "run.list": (("task_id",), (), runs),
    "run.submit": (("id", "result", "evidence"), ("result_links",), workflow.submit),
    "run.review": (("id", "decision", "note"), ("kind", "targets", "po_chat_url", "prior_decision"), workflow.review),
    "run.reworkChildren": (("id", "child_ids"), (), completion.rework_children),
    "run.requestCompletion": (("id", "kind"), ("targets", "target_lines", "po_chat_url", "prior_decision", "replaces"), completion.prepare),
    "run.verifyCompletion": (("id",), ("pr_urls",), completion.verify),
    "decision.resume": (("id",), (), completion.resume),
    "run.resume": (("id",), (), resume),
    "decision.register": (("request_id", "task_id", "question", "impact", "recommendation", "po_chat_url", "options"),
                          ("run_id",), decisions.register),
    "decision.list": ((), (), decisions.list_all),
    "decision.answer": (("id",), ("choice", "answer", "reason"), decisions.answer),
    "decision.retry": (("id",), (), decisions.retry),
}
LISTS = {"after", "links", "result_links", "work_paths", "worktrees", "options", "pr_urls", "child_ids"}
READS = {k for k in OPERATIONS if k.endswith((".show", ".list", "Preview"))}
ENUMS = {"status": ["active", "archived"], "mode": ["plan", "manual", "delegate", "batch"],
         "decision": ["accept", "reject"], "owner": ["human", "unassigned"],
         "grade": list(cards.GRADES)}


def schema(name):
    required, optional, _ = OPERATIONS[name]
    props = {}
    for key in required + optional:
        if key == "targets":
            props[key] = {"type": "array", "items": {"type": "object", "required": list(TARGET_FIELDS),
                          "additionalProperties": False, "properties": {k: {"type": "string"} for k in TARGET_FIELDS}}}
        elif key in LISTS:
            props[key] = {"type": "array", "items": {"type": "string"}}
        elif key == "expected_revision":
            props[key] = {"type": "integer", "minimum": 1}
        elif key in ENUMS:
            props[key] = {"type": "string", "enum": ENUMS[key]}
        else:
            props[key] = {"type": "string"}
    return {"type": "object", "properties": props, "required": list(required), "additionalProperties": False}


def validate(name, args):
    require(isinstance(name, str) and name in OPERATIONS, "알 수 없는 명령입니다.", "invalid")
    require(isinstance(args, dict), "인자는 JSON 객체여야 합니다.", "invalid")
    spec = schema(name)
    require(set(spec["required"]) <= args.keys() <= spec["properties"].keys(),
            "필수 인자 또는 인자 이름을 확인하세요.", "invalid")
    for key, val in args.items():
        if key == "targets":
            ok = isinstance(val, list)
        elif key in LISTS:
            ok = isinstance(val, list) and all(isinstance(x, str) for x in val)
        elif key == "expected_revision":
            ok = type(val) is int and val > 0
        else:
            ok = isinstance(val, str)
        require(ok, f"잘못된 {key} 자료형입니다.", "invalid")


def authorize(s, actor, name, args):
    """Agent MCP/CLI sessions inherit their binding. The local owner controls the machine."""
    if not actor:
        return
    run = s.run(actor)
    card_id = run["task_id"]
    card = s.task(card_id)

    def in_scope(id):
        return id == card_id or s.task(id)["parent_id"] == card_id

    if name == "project.show" and args["id"] == card["project_id"]:
        return
    if name in ("task.show", "task.edit", "task.depend"):
        if in_scope(args["id"]) and (name == "task.show" or run["mode"] == "plan"):
            return
    if name == "task.create" and run["mode"] == "plan" and args.get("parent_id") == card_id:
        return
    if name == "run.show" and in_scope(s.run(args["id"])["task_id"]):
        return
    if name == "decision.register" and run["mode"] in ("plan", "batch"):
        if run["executor"] == "paseo" and in_scope(args["task_id"]) and run["chat_url"] == args["po_chat_url"]:
            return
    if run["mode"] == "plan" and run["executor"] == "paseo" and run["chat_url"]:
        if name == "run.requestCompletion" and s.run(args["id"])["task_id"] == card_id:
            if args.get("po_chat_url", run["chat_url"]) == run["chat_url"]:
                return
        if name in ("run.verifyCompletion", "run.reworkChildren"):
            item = decisions.show(s, args["id"])
            if item["context"]["task_id"] == card_id and item["po_chat_url"] == run["chat_url"]:
                return
        if name == "run.review" and in_scope(s.run(args["id"])["task_id"]) and not s.run(args["id"])["batch_id"]:
            return
    if name == "run.submit" and args["id"] == actor and run["mode"] == "delegate":
        return
    if name == "run.review" and run["mode"] == "batch" and s.run(args["id"])["batch_id"] == actor:
        return
    raise BoardError("연결된 대화의 담당 범위를 벗어난 명령입니다.", "forbidden")


def invoke(s, name, args, *, actor=None, wake=True):
    if name == "folder.pick":
        from .picker import pick
        require(not actor and not os.environ.get("WORKBOARD_RUN_ID"), "사용자 화면에서 폴더를 선택하세요.", "forbidden")
        require(isinstance(args, dict) and set(args) <= {"kind", "path"} and
                isinstance(args.get("kind"), str) and isinstance(args.get("path", ""), str),
                "폴더 선택 요청을 확인하세요.", "invalid")
        return pick(**args)
    validate(name, args)
    inherited = os.environ.get("WORKBOARD_RUN_ID")
    require(not actor or not inherited or actor == inherited, "다른 실행의 담당자로 변경할 수 없습니다.", "forbidden")
    actor = inherited or actor
    if name == "run.verifyCompletion":
        authorize(s, actor, name, args)
        return completion.verify(s, **args)
    if name == "task.cleanup":
        authorize(s, actor, name, args)
        return cleanup.cleanup(s, **args)
    with s.transaction(write=name not in READS):
        authorize(s, actor, name, args)
        kwargs = dict(args)
        if name in ("run.submit", "run.review"):
            kwargs["actor"] = actor
        result = OPERATIONS[name][2](s, **kwargs)
    if wake:
        from .worker import wake_worker
        wake_worker(s)
    return result
