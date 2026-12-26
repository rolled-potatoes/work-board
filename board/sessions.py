"""One main session works a card. It records reports; the user answers, holds and finishes.

The board never starts or directs these sessions. The tables stay outside the versioned
schema so conversations on the previous build keep opening the same database.
"""
from .db import now, require, uid

SCHEMA = (
    """CREATE TABLE task_sessions (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
        chat_url TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT
    )""",
    "CREATE UNIQUE INDEX one_session ON task_sessions(task_id) WHERE ended_at IS NULL",
    """CREATE TABLE task_reports (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES task_sessions ON DELETE CASCADE,
        playbook TEXT NOT NULL, step TEXT NOT NULL, done TEXT NOT NULL, evidence TEXT NOT NULL,
        remaining TEXT NOT NULL, next TEXT NOT NULL, created_at TEXT NOT NULL
    )""",
    "CREATE INDEX card_reports ON task_reports(task_id)",
    """CREATE TABLE task_holds (
        task_id TEXT PRIMARY KEY REFERENCES tasks ON DELETE CASCADE, reason TEXT NOT NULL, held_at TEXT NOT NULL
    )""",
)
INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_task_sessions_task ON task_sessions(task_id)",
    "CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id)",
    "CREATE INDEX IF NOT EXISTS idx_decisions_task ON decisions(json_extract(context,'$.task_id'))",
    "CREATE INDEX IF NOT EXISTS idx_decisions_queued ON decisions(delivery) WHERE delivery='queued'",
)
REPORT = ("playbook", "step", "done", "evidence", "remaining", "next")
# Commands only the user gives. MCP does not offer them to agents.
USER_ONLY = {"task.hold", "task.resume", "task.finish"}


def ensure_tables(s):
    def missing():
        return (not s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_holds'")
                or not s.one("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_decisions_queued'"))
    if missing():
        with s.transaction():
            if missing():
                for statement in SCHEMA:
                    s.db.execute(statement.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
                                 .replace("INDEX ", "INDEX IF NOT EXISTS "))
                for statement in INDEXES:
                    s.db.execute(statement)


def current(s, task_id):
    return s.one("SELECT * FROM task_sessions WHERE task_id=? AND ended_at IS NULL", task_id)


def used(s, task_id):
    return bool(s.one("SELECT 1 FROM task_sessions WHERE task_id=? LIMIT 1", task_id))


def ready(s, task):
    """Cards this one depends on, and those its parent depends on, are finished."""
    keys = list(task["after"])
    if task["parent_id"]:
        keys.extend(s.task(task["parent_id"])["after"])
    return all(s.task(key)["status"] == "done" for key in keys)


def address(value):
    from .decisions import CHAT_URL
    require(CHAT_URL.fullmatch(value), "메인 세션의 Paseo 대화 주소를 입력하세요.", "invalid")
    return value


def owned(s, task_id, chat_url):
    session = current(s, task_id)
    require(session and session["chat_url"] == chat_url, "이 카드의 현재 메인 세션만 기록할 수 있습니다.")
    return session


def open_session(s, task_id, chat_url):
    s.db.execute("INSERT INTO task_sessions(id,task_id,chat_url,started_at) VALUES(?,?,?,?)",
                 (uid(), task_id, chat_url, now()))
    sync_questions(s, task_id)


def attach(s, id, chat_url):
    task = s.task(id)
    address(chat_url)
    session = current(s, id)
    if session:
        require(session["chat_url"] == chat_url, "다른 메인 세션이 맡은 카드입니다. 교체하려면 task handoff를 사용하세요.")
        return result(s, id)
    require(task["status"] != "done", "완료한 카드입니다.")
    require(not s.project(task["project_id"])["archived_at"], "프로젝트를 먼저 복원하세요.")
    require(ready(s, task), "선행 카드의 완료를 기다립니다.")
    open_session(s, id, chat_url)
    return result(s, id)


def handoff(s, id, from_chat_url, chat_url):
    """Replace a stopped session. Answers that have not arrived follow the card to the new one."""
    address(chat_url)
    require(from_chat_url != chat_url, "이전 세션과 다른 세션을 지정하세요.", "invalid")
    session = current(s, id)
    if session and session["chat_url"] == chat_url:
        require(s.one("SELECT 1 FROM task_sessions WHERE task_id=? AND chat_url=? AND ended_at IS NOT NULL", id, from_chat_url),
                "이 카드의 현재 메인 세션을 확인하세요.")
        return result(s, id)
    require(session and session["chat_url"] == from_chat_url, "이 카드의 현재 메인 세션을 확인하세요.")
    s.db.execute("UPDATE task_sessions SET ended_at=? WHERE id=?", (now(), session["id"]))
    open_session(s, id, chat_url)
    s.db.execute("""UPDATE decisions SET po_chat_url=?,delivery_error=NULL,
                    delivery=CASE WHEN answered_at IS NULL THEN delivery ELSE 'queued' END
                    WHERE json_extract(context,'$.task_id')=? AND po_chat_url=?
                    AND (answered_at IS NULL OR delivery IN ('queued','failed'))""", (chat_url, id, from_chat_url))
    return result(s, id)


def report(s, id, chat_url, playbook, step, done, next, evidence="", remaining=""):
    session = owned(s, id, chat_url)
    values = {"playbook": playbook, "step": step, "done": done, "evidence": evidence, "remaining": remaining, "next": next}
    values = {key: value.strip() for key, value in values.items()}
    require(all(values[key] for key in ("playbook", "step", "done", "next")),
            "playbook, 단계, 한 일, 다음 행동을 입력하세요.", "invalid")
    last = latest(s, id)
    if not last or last["session_id"] != session["id"] or any(last[key] != values[key] for key in REPORT):
        s.db.execute("INSERT INTO task_reports VALUES(?,?,?,?,?,?,?,?,?,?)",
                     (uid(), id, session["id"], *(values[key] for key in REPORT), now()))
        last = latest(s, id)
    # An older process can register or answer a question without moving the card.
    sync_questions(s, id)
    # Tells the session that the user paused this card.
    return dict(last, hold=held(s, id))


def latest(s, task_id):
    return s.one("SELECT * FROM task_reports WHERE task_id=? ORDER BY rowid DESC LIMIT 1", task_id)


def held(s, task_id):
    return s.one("SELECT reason,held_at FROM task_holds WHERE task_id=?", task_id)


def hold(s, id, reason=""):
    require(current(s, id), "메인 세션이 맡은 진행 중인 카드를 지정하세요.")
    s.db.execute("""INSERT INTO task_holds VALUES(?,?,?) ON CONFLICT(task_id)
                    DO UPDATE SET reason=excluded.reason""", (id, reason.strip(), now()))
    return result(s, id)


def resume(s, id):
    require(used(s, id), "메인 세션이 맡은 카드를 지정하세요.")
    if s.db.execute("DELETE FROM task_holds WHERE task_id=?", (id,)).rowcount:
        s.db.execute("UPDATE tasks SET changed_at=workboard_now() WHERE id=?", (id,))
    return result(s, id)


def unanswered(s, task_id):
    return s.one("""SELECT COUNT(*) AS n FROM decisions WHERE json_extract(context,'$.task_id')=?
                    AND answered_at IS NULL AND json_extract(context,'$.superseded_by') IS NULL
                    AND json_extract(context,'$.closed') IS NULL""", task_id)["n"]


def finish(s, id):
    """The user closes a card, with or without a session, after looking at the result."""
    task = s.task(id)
    if task["status"] == "done":
        return result(s, id)
    require(not held(s, id), "보류한 카드입니다. 먼저 재개하세요.")
    require(all(child["status"] == "done" for child in s.children(id)), "하위 카드를 먼저 완료하세요.")
    s.db.execute("UPDATE task_sessions SET ended_at=? WHERE task_id=? AND ended_at IS NULL", (now(), id))
    # The work is over. Open questions close and answers on their way stop, without a message.
    from .decisions import close_open
    close_open(s, [id], "카드 완료")
    s.db.execute("""UPDATE decisions SET delivery='local',delivery_error=NULL
                    WHERE json_extract(context,'$.task_id')=? AND delivery IN ('queued','failed')""", (id,))
    s.status(id, "done")
    return result(s, id)


def check_question(s, task_id, chat_url):
    """A question on a session card comes from its current session. Returns whether this is such a card."""
    if not used(s, task_id):
        return False
    owned(s, task_id, chat_url)
    return True


def sync_questions(s, task_id):
    if current(s, task_id):
        s.status(task_id, "awaiting" if unanswered(s, task_id) else "running")


def _summaries(s, filter_sql, param):
    from .db import dump
    rows = s.rows(f"""WITH target AS (
                          SELECT t.id FROM tasks t
                          WHERE {filter_sql}
                            AND EXISTS (SELECT 1 FROM task_sessions u WHERE u.task_id=t.id)
                      ), dec_ans AS (
                          SELECT json_extract(d.context,'$.task_id') AS task_id, MAX(d.answered_at) AS answered_at
                          FROM decisions d JOIN target tgt ON tgt.id=json_extract(d.context,'$.task_id')
                          WHERE d.answered_at IS NOT NULL
                          GROUP BY 1
                      ), dec_err AS (
                          SELECT task_id, delivery_error FROM (
                              SELECT json_extract(d.context,'$.task_id') AS task_id, d.delivery_error,
                                     ROW_NUMBER() OVER (PARTITION BY json_extract(d.context,'$.task_id') ORDER BY d.rowid DESC) AS rn
                              FROM decisions d JOIN target tgt ON tgt.id=json_extract(d.context,'$.task_id')
                              WHERE d.delivery='failed' AND json_extract(d.context,'$.superseded_by') IS NULL
                          ) WHERE rn=1
                      )
                      SELECT t.id, live.chat_url, live.started_at, h.held_at, h.reason,
                             r.playbook, r.step, r.next, r.created_at AS reported_at,
                             da.answered_at, de.delivery_error
                      FROM target tgt
                      JOIN tasks t ON t.id=tgt.id
                      LEFT JOIN task_sessions live ON live.task_id=t.id AND live.ended_at IS NULL
                      LEFT JOIN task_holds h ON h.task_id=t.id
                      LEFT JOIN task_reports r ON r.rowid=(SELECT MAX(rowid) FROM task_reports WHERE task_id=t.id)
                      LEFT JOIN dec_ans da ON da.task_id=t.id
                      LEFT JOIN dec_err de ON de.task_id=t.id""", dump(list(param)))
    return {row["id"]: {
        "session": {"chat_url": row["chat_url"], "started_at": row["started_at"]} if row["chat_url"] else None,
        "report": {"playbook": row["playbook"], "step": row["step"], "next": row["next"],
                   "created_at": row["reported_at"]} if row["reported_at"] else None,
        "hold": {"reason": row["reason"], "held_at": row["held_at"]} if row["held_at"] else None,
        "last_at": max(filter(None, (row["started_at"], row["reported_at"], row["answered_at"])), default=None),
        "delivery_error": row["delivery_error"],
    } for row in rows}


def summaries(s, project_id):
    return summaries_for_projects(s, [project_id])


def summaries_for_projects(s, project_ids):
    if not project_ids:
        return {}
    return _summaries(s, "t.project_id IN (SELECT value FROM json_each(?))", project_ids)


def summaries_for_tasks(s, task_ids):
    if not task_ids:
        return {}
    return _summaries(s, "t.id IN (SELECT value FROM json_each(?))", task_ids)


def flow(s, task, summary):
    if summary is None:
        return None
    return dict(summary,
                sessions=s.rows("SELECT chat_url,started_at,ended_at FROM task_sessions WHERE task_id=? ORDER BY rowid DESC", task["id"]),
                reports=s.rows("SELECT * FROM task_reports WHERE task_id=? ORDER BY rowid DESC", task["id"]))


def result(s, id):
    task = s.task(id)
    return dict(task, flow=flow(s, task, summaries_for_tasks(s, [id]).get(id)))
