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
REPORT = ("playbook", "step", "done", "evidence", "remaining", "next")
# Commands only the user gives. MCP does not offer them to agents.
USER_ONLY = {"task.hold", "task.resume", "task.finish"}


def ensure_tables(s):
    def missing():
        return not s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='task_holds'")
    if missing():
        with s.transaction():
            if missing():
                for statement in SCHEMA:
                    s.db.execute(statement.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
                                 .replace("INDEX ", "INDEX IF NOT EXISTS "))


def current(s, task_id):
    return s.one("SELECT * FROM task_sessions WHERE task_id=? AND ended_at IS NULL", task_id)


def used(s, task_id):
    return bool(s.one("SELECT 1 FROM task_sessions WHERE task_id=? LIMIT 1", task_id))


# A root card and its children work one way. Legacy runs on either side move the status of
# the other, so a main session and a run never share one family.
FAMILY = "SELECT id FROM tasks WHERE id=:root OR parent_id=:root"


def root(task):
    return {"root": task["parent_id"] or task["id"]}


def family(s, task):
    return bool(s.db.execute(f"SELECT 1 FROM task_sessions WHERE task_id IN ({FAMILY}) LIMIT 1", root(task)).fetchone())


def require_legacy(s, task):
    require(not family(s, task),
            "메인 세션이 맡은 카드이거나 상위·하위 카드에 메인 세션이 있습니다. 기존 실행 방식과 함께 쓸 수 없습니다.")


def legacy_open(s, task):
    return bool(s.db.execute(f"""SELECT 1 FROM runs WHERE task_id IN ({FAMILY})
                                 AND (mode='plan' OR state IN ('queued','working','review')) LIMIT 1""", root(task)).fetchone())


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
    from .workflow import predecessors
    task = s.task(id)
    address(chat_url)
    session = current(s, id)
    if session:
        require(session["chat_url"] == chat_url, "다른 메인 세션이 맡은 카드입니다. 교체하려면 task handoff를 사용하세요.")
        return result(s, id)
    require(task["status"] != "done", "완료한 카드입니다.")
    require(not s.project(task["project_id"])["archived_at"], "프로젝트를 먼저 복원하세요.")
    require(task["status"] != "awaiting" and not legacy_open(s, task),
            "이 카드나 상위·하위 카드에 기존 실행이 있습니다. 기존 방식으로 마무리하거나 새 카드를 만드세요.")
    require(predecessors(s, task) is not None, "선행 카드의 완료를 기다립니다.")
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
    s.db.execute("DELETE FROM task_holds WHERE task_id=?", (id,))
    return result(s, id)


def unanswered(s, task_id):
    return s.one("""SELECT COUNT(*) AS n FROM decisions WHERE json_extract(context,'$.task_id')=?
                    AND answered_at IS NULL AND json_extract(context,'$.superseded_by') IS NULL""", task_id)["n"]


def finish(s, id):
    task = s.task(id)
    children = s.children(id)
    # A parent needs no session of its own when sessions did the work in its children.
    require(used(s, id) or (children and family(s, task)), "메인 세션이 맡은 카드를 지정하세요.")
    if task["status"] == "done":
        return result(s, id)
    require(not held(s, id), "보류한 카드입니다. 먼저 재개하세요.")
    require(not unanswered(s, id), "답하지 않은 질문이 있습니다. 내 결정에서 먼저 답하세요.")
    require(all(child["status"] == "done" for child in children), "하위 카드를 먼저 완료하세요.")
    require(not s.active(id), "이 카드에 기존 실행이 있습니다. 먼저 마무리하세요.")
    s.db.execute("UPDATE task_sessions SET ended_at=? WHERE task_id=? AND ended_at IS NULL", (now(), id))
    # The work is over, so an answer still on its way has no session to continue.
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


def proof(s, task_id):
    """What a finished session card, or a parent of session cards, hands to cards that depend on it."""
    if not used(s, task_id):
        results = []
        for child in s.children(task_id):
            run = None if used(s, child["id"]) else s.one(
                "SELECT result,evidence FROM runs WHERE task_id=? AND state='accepted' ORDER BY rowid DESC LIMIT 1", child["id"])
            results.append((child["title"], run or proof(s, child["id"])))
        return {"id": None, "result": "\n".join(f"{title} · {item['result']}" for title, item in results),
                "evidence": "\n".join(f"{title} · {item['evidence']}" for title, item in results),
                "links": [], "review_note": "사용자가 완료했습니다."}
    last = latest(s, task_id) or {}
    return {"id": last.get("id"), "result": last.get("done", ""), "evidence": last.get("evidence", ""),
            "links": [], "review_note": "사용자가 완료했습니다."}


def summaries(s, project_id):
    rows = s.rows("""SELECT t.id, live.chat_url, live.started_at, h.held_at, h.reason,
                            r.playbook, r.step, r.next, r.created_at AS reported_at,
                            (SELECT MAX(answered_at) FROM decisions WHERE json_extract(context,'$.task_id')=t.id) AS answered_at,
                            (SELECT delivery_error FROM decisions WHERE json_extract(context,'$.task_id')=t.id
                             AND delivery='failed' AND json_extract(context,'$.superseded_by') IS NULL
                             ORDER BY rowid DESC LIMIT 1) AS delivery_error
                     FROM tasks t
                     LEFT JOIN task_sessions live ON live.task_id=t.id AND live.ended_at IS NULL
                     LEFT JOIN task_holds h ON h.task_id=t.id
                     LEFT JOIN task_reports r ON r.rowid=(SELECT MAX(rowid) FROM task_reports WHERE task_id=t.id)
                     WHERE t.project_id=? AND EXISTS (SELECT 1 FROM task_sessions u WHERE u.task_id=t.id)""", project_id)
    return {row["id"]: {
        "session": {"chat_url": row["chat_url"], "started_at": row["started_at"]} if row["chat_url"] else None,
        "report": {"playbook": row["playbook"], "step": row["step"], "next": row["next"],
                   "created_at": row["reported_at"]} if row["reported_at"] else None,
        "hold": {"reason": row["reason"], "held_at": row["held_at"]} if row["held_at"] else None,
        "last_at": max(filter(None, (row["started_at"], row["reported_at"], row["answered_at"])), default=None),
        "delivery_error": row["delivery_error"],
    } for row in rows}


def detail(s, task, summary):
    if summary is None:
        return None
    return dict(summary,
                sessions=s.rows("SELECT chat_url,started_at,ended_at FROM task_sessions WHERE task_id=? ORDER BY rowid DESC", task["id"]),
                reports=s.rows("SELECT * FROM task_reports WHERE task_id=? ORDER BY rowid DESC", task["id"]))


def result(s, id):
    task = s.task(id)
    return dict(task, flow=detail(s, task, summaries(s, task["project_id"]).get(id)))
