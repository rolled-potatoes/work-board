"""The operation catalog is shared by the CLI, MCP, and the Paseo board."""
import os

from . import activity, cards, decisions, deletion, history, policy, sessions
from .db import EARLIER, BoardError, now, require

STATUSES = ("todo", "running", "awaiting", "done")


def projects(s, status="active"):
    require(status in ENUMS["status"], "프로젝트 목록 구분을 확인하세요.", "invalid")
    return s.projects(archived=(status == "archived"))


def archive(s, id):
    s.db.execute("UPDATE projects SET archived_at=COALESCE(archived_at, ?) WHERE id=?", (now(), id))
    return s.project(id)


def restore(s, id):
    s.db.execute("UPDATE projects SET archived_at=NULL WHERE id=?", (id,))
    return s.project(id)


def tasks(s, project_id):
    s.project(project_id)
    flows = sessions.summaries(s, project_id)
    return [dict(task, flow=flows.get(task["id"])) for task in s.tasks(project_id)]


def task_detail(s, id):
    task = s.task(id)
    children = s.children(id)
    flows = sessions.summaries_for_tasks(s, [id, *(child["id"] for child in children)])
    return dict(task, flow=sessions.flow(s, task, flows.get(id)),
                children=[dict(child, flow=flows.get(child["id"])) for child in children],
                runs=history.runs(s, id), completion=history.completion(s, id), questions=history.questions(s, id))


def kanban(s, period, status="active", project_id="", view="full"):
    require(view in ENUMS["view"], "보드 조회 형식을 확인하세요.", "invalid")
    ps = projects(s, status)
    ids = [p["id"] for p in ps if not project_id or p["id"] == project_id]
    flows = sessions.summaries_for_projects(s, ids)
    cards_list = [dict(task, flow=flows.get(task["id"]))
                  for task in s.tasks_for_projects(ids, include_body=(view != "summary"))]
    return {"projects": ps, "cards": cards_list, "visible_roots": activity.visible_roots(s, ids, period)}


def counts(s):
    """Open top-level cards of active projects per status, without card bodies or a period limit."""
    stages = dict.fromkeys(STATUSES[:-1], 0)
    for status, n in s.db.execute("""SELECT t.status, COUNT(*) FROM tasks t JOIN projects p ON p.id=t.project_id
                                     WHERE p.archived_at IS NULL AND t.parent_id IS NULL AND t.status!='done'
                                     GROUP BY t.status"""):
        stages[EARLIER.get(status, status)] += n
    return {"stages": stages, "total": sum(stages.values())}


def chats(s):
    """Conversations and the cards they belong to: main sessions, askers and earlier runs."""
    rows = s.rows("""SELECT c.chat_url, t.id AS task_id, json_extract(t.body,'$.title') AS title, t.status,
                            p.title AS project_title, p.archived_at IS NOT NULL AS archived,
                            live.id IS NOT NULL AS current, r.step, r.next
                     FROM (SELECT chat_url, task_id FROM task_sessions
                           UNION SELECT po_chat_url, json_extract(context,'$.task_id') FROM decisions
                           UNION SELECT chat_url, task_id FROM runs) c
                     JOIN tasks t ON t.id=c.task_id JOIN projects p ON p.id=t.project_id
                     LEFT JOIN task_sessions live ON live.task_id=t.id AND live.chat_url=c.chat_url AND live.ended_at IS NULL
                     LEFT JOIN task_reports r ON r.rowid=(SELECT MAX(rowid) FROM task_reports WHERE task_id=t.id)
                     WHERE c.chat_url!='' ORDER BY current DESC, t.status='done', t.rowid DESC""")
    return [dict(row, status=EARLIER.get(row["status"], row["status"]), archived=bool(row["archived"]),
                 current=bool(row["current"])) for row in rows]


# Positional parameters, optional parameters, implementation.
OPERATIONS = {
    "board.kanban": (("period",), ("status", "project_id", "view"), kanban),
    "board.counts": ((), (), counts),
    "board.chats": ((), (), chats),
    "board.modelPolicy": ((), (), policy.policy),
    "board.modelCatalog": ((), (), policy.host_catalog),
    "board.editModels": (("grade", "candidates", "expected_revision"), (), policy.edit),
    "project.list": ((), ("status",), projects),
    "project.show": (("id",), (), lambda s, id: s.project(id)),
    "project.create": (("title",), ("cwd", "work_paths"), cards.project_create),
    "project.edit": (("id",), ("title", "cwd", "work_paths"), cards.project_edit),
    "project.archive": (("id",), (), archive),
    "project.restore": (("id",), (), restore),
    "project.delete": (("id",), (), deletion.project_delete),
    "task.list": (("project_id",), (), tasks),
    "task.show": (("id",), (), task_detail),
    "task.create": (("project_id", "title"), ("parent_id", *cards.FIELDS[1:]), cards.task_create),
    "task.edit": (("id",), (*cards.FIELDS, "expected_revision"), cards.task_edit),
    "task.depend": (("id", "after"), ("expected_revision",), cards.task_depend),
    "task.delete": (("id",), ("expected_revision",), deletion.task_delete),
    "task.attach": (("id", "chat_url"), (), sessions.attach),
    "task.handoff": (("id", "from_chat_url", "chat_url"), (), sessions.handoff),
    "task.report": (("id", "chat_url", "playbook", "step", "done", "next"), ("evidence", "remaining"), sessions.report),
    "task.hold": (("id",), ("reason",), sessions.hold),
    "task.resume": (("id",), (), sessions.resume),
    "task.finish": (("id",), (), sessions.finish),
    "decision.register": (("request_id", "task_id", "question", "impact", "recommendation", "po_chat_url", "options"),
                          ("detail",), decisions.register),
    "decision.list": ((), (), decisions.list_all),
    "decision.answer": (("id",), ("choice", "answer"), decisions.answer),
    "decision.retry": (("id",), (), decisions.retry),
    "decision.close": (("id", "reason"), ("answer",), decisions.close),
}
INTEGERS = {"expected_revision"}
LISTS = {"candidates", "after", "links", "work_paths", "options"}
READS = {"board.kanban", "board.counts", "board.chats", "board.modelPolicy"} | {k for k in OPERATIONS if k.endswith((".show", ".list"))}
ENUMS = {"status": ["active", "archived"], "grade": list(cards.GRADES), "view": ["full", "summary"]}


def schema(name):
    required, optional, _ = OPERATIONS[name]
    props = {}
    for key in required + optional:
        if key in LISTS:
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
        if key in LISTS:
            ok = isinstance(val, list) and all(isinstance(x, str) for x in val)
        elif key in INTEGERS:
            ok = type(val) is int and val > 0
        else:
            ok = isinstance(val, str)
        require(ok, f"잘못된 {key} 자료형입니다.", "invalid")


def invoke(s, name, args, *, earlier_run=None, wake=True):
    if name == "folder.pick":
        from .picker import pick
        require(isinstance(args, dict) and set(args) <= {"kind", "path"} and
                isinstance(args.get("kind"), str) and isinstance(args.get("path", ""), str),
                "폴더 선택 요청을 확인하세요.", "invalid")
        return pick(**args)
    validate(name, args)
    # Conversations that earlier builds started for one run can still read the board.
    if (earlier_run or os.environ.get("WORKBOARD_RUN_ID")) and name not in READS:
        raise BoardError("이전 방식의 실행은 종료됐습니다. 새 세션에서 카드를 맡으세요.", "forbidden")
    if name in ("board.editModels", "board.modelCatalog"):
        # These wait for the host and take their own short transaction.
        return OPERATIONS[name][2](s, **args)
    with s.transaction(write=name not in READS):
        result = OPERATIONS[name][2](s, **args)
    if wake and name not in READS:
        from .worker import wake_worker
        wake_worker(s)
    return result
