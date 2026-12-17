"""The operation catalog is shared by the CLI, MCP, and both boards."""
import os

from . import activity, auto_cleanup, cards, cleanup, completion, decisions, deletion, models, po, sessions, workflow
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
    summaries = po.summaries(s, project_id)
    flows = sessions.summaries(s, project_id)
    return [dict(task, assigned_po=summaries[task["id"]], flow=flows.get(task["id"])) for task in s.tasks(project_id)]


def kanban(s, period, status="active", project_id=""):
    ps = projects(s, status)
    ids = [p["id"] for p in ps if not project_id or p["id"] == project_id]
    return {"projects": ps, "cards": [item for id in ids for item in tasks(s, id)],
            "visible_roots": activity.visible_roots(s, ids, period)}


COUNTED = ("todo", "planning", "ready", "running", "review", "awaiting")


def counts(s):
    """Open top-level cards of active projects per status, without card bodies or a period limit."""
    found = dict(s.db.execute("""SELECT t.status, COUNT(*) FROM tasks t JOIN projects p ON p.id=t.project_id
                                 WHERE p.archived_at IS NULL AND t.parent_id IS NULL AND t.status!='done'
                                 GROUP BY t.status"""))
    stages = {status: found.get(status, 0) for status in COUNTED}
    return {"stages": stages, "total": sum(stages.values())}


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
    "board.modelPolicy": ((), (), models.policy),
    "board.modelCatalog": ((), (), models.host_catalog),
    "board.editModels": (("cell", "candidates", "expected_revision"), (), models.edit),
    "project.modelPolicy": (("id",), (), models.project_policy),
    "project.modelCatalog": (("id",), (), models.host_catalog),
    "task.chooseModel": (("task_id", "purpose", "choice", "reason", "expected_revision", "policy_revision"), (), models.choose),
    "run.replaceModel": (("id", "job_id", "request_id", "choice", "reason", "expected_revision", "policy_revision"), (), models.replace),
    "run.assignPlan": (("task_id", "request_id", "expected_revision", "secretary_url", "instruction"),
                       ("choice", "reason", "po_chat_url", "policy_revision"), models.assign_plan),
    "run.continuePlan": (("id", "expected_revision"), (), models.continue_plan),
    "project.list": ((), ("status",), projects),
    "project.archive": (("id",), (), archive),
    "project.restore": (("id",), (), restore),
    "project.create": (("title",), ("cwd", "work_paths"), cards.project_create),
    "project.show": (("id",), (), lambda s, id: s.project(id)),
    "project.delete": (("id",), (), deletion.project_delete),
    "project.edit": (("id",), ("title", "cwd", "work_paths"), cards.project_edit),
    "board.kanban": (("period",), ("status", "project_id"), kanban),
    "board.counts": ((), (), counts),
    "task.cleanupRetry": (("id", "resource_id"), (), auto_cleanup.retry),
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
    "task.attach": (("id", "chat_url"), (), sessions.attach),
    "task.handoff": (("id", "from_chat_url", "chat_url"), (), sessions.handoff),
    "task.report": (("id", "chat_url", "playbook", "step", "done", "next"), ("evidence", "remaining"), sessions.report),
    "task.hold": (("id",), ("reason",), sessions.hold),
    "task.resume": (("id",), (), sessions.resume),
    "task.finish": (("id",), (), sessions.finish),
    "run.start": (("task_id", "mode"), ("request_id", "expected_revision", "reviewer"), workflow.start),
    "run.show": (("id",), (), lambda s, id: s.run(id)),
    "run.list": (("task_id",), (), runs),
    "run.submit": (("id", "result", "evidence"), ("result_links",), workflow.submit),
    "run.review": (("id", "decision", "note"), ("kind", "targets", "po_chat_url", "prior_decision", "reviewed_revision"),
                   workflow.review),
    "run.reworkChildren": (("id", "child_ids"), (), completion.rework_children),
    "run.requestCompletion": (("id", "kind"), ("targets", "target_lines", "po_chat_url", "prior_decision", "replaces"), completion.prepare),
    "run.verifyCompletion": (("id",), ("pr_urls",), completion.verify),
    "decision.resume": (("id",), (), completion.resume),
    "run.resume": (("id",), (), resume),
    "decision.register": (("request_id", "task_id", "question", "impact", "recommendation", "po_chat_url", "options"),
                          ("run_id", "detail"), decisions.register),
    "decision.list": ((), (), decisions.list_all),
    "decision.answer": (("id",), ("choice", "answer", "reason"), decisions.answer),
    "decision.retry": (("id",), (), decisions.retry),
}
INTEGERS = {"expected_revision", "policy_revision", "reviewed_revision"}
LISTS = {"candidates", "after", "links", "result_links", "work_paths", "worktrees", "options", "pr_urls", "child_ids"}
READS = {"board.kanban", "board.counts", "board.modelPolicy", "project.modelPolicy"} | {k for k in OPERATIONS if k.endswith((".show", ".list", "Preview"))}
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
        elif key in INTEGERS:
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
        elif key in INTEGERS:
            ok = type(val) is int and val > 0
        else:
            ok = isinstance(val, str)
        require(ok, f"잘못된 {key} 자료형입니다.", "invalid")


def assigned_actor(s, actor, name, args):
    """An existing PO's MCP retains its first run binding across assignments."""
    if not actor:
        return actor
    original = s.run(actor)
    if original["mode"] != "plan" or not original["agent_id"]:
        return actor
    if name in ("run.show", "run.review", "run.requestCompletion", "run.continuePlan", "run.replaceModel"):
        subject_id = s.run(args["id"])["task_id"]
    elif name in ("task.show", "task.edit", "task.depend"):
        subject_id = args["id"]
    elif name in ("task.chooseModel", "run.start", "decision.register"):
        subject_id = args["task_id"]
    elif name == "task.create" and args.get("parent_id"):
        subject_id = args["parent_id"]
    elif name in ("run.verifyCompletion", "run.reworkChildren"):
        subject_id = decisions.show(s, args["id"])["context"]["task_id"]
    elif name in ("project.show", "project.modelPolicy", "project.modelCatalog"):
        same_project = s.one("""SELECT r.id FROM runs r JOIN tasks t ON t.id=r.task_id
                                WHERE r.mode='plan' AND r.agent_id=? AND t.project_id=? LIMIT 1""",
                             original["agent_id"], args["id"])
        return same_project["id"] if same_project else actor
    else:
        return actor
    subject = s.task(subject_id)
    bound = s.one("""SELECT id FROM runs WHERE mode='plan' AND agent_id=? AND task_id IN (?,?)
                     ORDER BY task_id=? DESC LIMIT 1""", original["agent_id"], subject_id, subject["parent_id"], subject_id)
    return bound["id"] if bound else actor


def approved_plan(s, run):
    """A PO started without a secretary may dispatch once the user chose to start its planning review."""
    if not run["chat_url"]:
        return False
    return s.one("""SELECT 1 FROM decisions WHERE request_id LIKE 'planning-review:%'
                    AND json_extract(context,'$.task_id')=? AND po_chat_url=?
                    AND answer_kind='choice' AND answer LIKE '착수 승인%'
                    AND json_extract(context,'$.superseded_by') IS NULL LIMIT 1""",
                 run["task_id"], run["chat_url"]) is not None


def authorize(s, actor, name, args):
    """Agent MCP/CLI sessions inherit their binding. The local owner controls the machine."""
    if not actor:
        return
    run = s.run(actor)
    card_id = run["task_id"]
    card = s.task(card_id)

    def in_scope(id):
        return id == card_id or s.task(id)["parent_id"] == card_id

    if name == "board.modelPolicy":
        return
    if name in ("project.show", "project.modelPolicy", "project.modelCatalog") and args["id"] == card["project_id"]:
        return
    if run["mode"] == "plan":
        if name == "task.chooseModel" and in_scope(args["task_id"]):
            return
        if name == "run.replaceModel" and in_scope(s.run(args["id"])["task_id"]):
            return
        if name == "run.continuePlan" and args["id"] == actor:
            return
        if (name == "run.start" and (models.active_assignment(s, run) or approved_plan(s, run))
                and in_scope(args["task_id"]) and args["mode"] in ("delegate", "batch")):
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
        result = completion.verify(s, **args)
        if wake:
            from .worker import wake_worker
            wake_worker(s)
        return result
    if name in ("board.editModels", "board.modelCatalog", "project.modelCatalog"):
        actor = assigned_actor(s, actor, name, args)
        authorize(s, actor, name, args)
        return OPERATIONS[name][2](s, **args)
    if name == "task.cleanup":
        authorize(s, actor, name, args)
        return cleanup.cleanup(s, **args)
    with s.transaction(write=name not in READS):
        actor = assigned_actor(s, actor, name, args)
        authorize(s, actor, name, args)
        kwargs = dict(args)
        if name in ("run.submit", "run.review", "task.chooseModel", "run.continuePlan", "run.replaceModel"):
            kwargs["actor"] = actor
        result = OPERATIONS[name][2](s, **kwargs)
    if wake:
        from .worker import wake_worker
        wake_worker(s)
    return result
