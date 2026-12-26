"""Questions from main sessions, their durable answers and delivery state."""
import json
import re

from .db import dump, now, require, uid


CHAT_URL = re.compile(r"paseo://h/([A-Za-z0-9_.~-]+)/agent/([A-Za-z0-9_.~-]+)")


def text(value):
    require(value.strip(), "공백이 아닌 값을 입력하세요.", "invalid")
    return value.strip()


def record(row):
    row["context"] = json.loads(row["context"])
    row["options"] = json.loads(row["options"])
    row.pop("request_id")
    return row


def show(s, id):
    row = s.one("SELECT * FROM decisions WHERE id=?", id)
    require(row, "결정 질문을 찾을 수 없습니다.", "not_found")
    return record(row)


def list_all(s):
    return [record(row) for row in s.rows(
        "SELECT * FROM decisions ORDER BY answer IS NOT NULL, rowid DESC")]


def register(s, request_id, task_id, question, impact, options, recommendation, po_chat_url, detail=None):
    detail = text(detail) if detail is not None else None
    request_id, question, impact, recommendation = map(text, (request_id, question, impact, recommendation))
    options = [text(option) for option in options]
    require(options and len(set(options)) == len(options), "서로 다른 제안을 입력하세요.", "invalid")
    require(CHAT_URL.fullmatch(po_chat_url), "질문하는 세션의 Paseo 대화 주소를 입력하세요.", "invalid")

    previous = s.one("SELECT * FROM decisions WHERE request_id=?", request_id)
    if previous:
        previous = record(previous)
        require(
            (previous["context"]["task_id"], previous["question"],
             previous["impact"], previous["options"], previous["recommendation"], previous["po_chat_url"],
             previous["context"].get("detail"))
            == (task_id, question, impact, options, recommendation, po_chat_url, detail),
            "같은 등록 키에 다른 질문 또는 연결 정보가 저장되어 있습니다.",
        )
        return previous

    from . import sessions
    task = s.task(task_id)
    require(task["status"] != "done", "완료한 카드에는 결정 질문을 등록할 수 없습니다.")
    by_session = sessions.check_question(s, task_id, po_chat_url)
    project = s.project(task["project_id"])
    context = {
        "project_id": project["id"], "project_title": project["title"],
        "task_id": task["id"], "task_title": task["title"],
        "task_revision": task["revision"], "run_id": None,
    }
    if detail is not None:
        context["detail"] = detail
    if by_session:
        context["main_session"] = True
    id = uid()
    s.db.execute("""INSERT INTO decisions
                    (id,request_id,context,question,impact,options,recommendation,po_chat_url,created_at)
                    VALUES (?,?,?,?,?,?,?,?,?)""",
                 (id, request_id, dump(context), question, impact, dump(options),
                  recommendation, po_chat_url, now()))
    if by_session:
        sessions.sync_questions(s, task_id)
    return show(s, id)


def answer(s, id, choice=None, answer=None):
    decision = show(s, id)
    require((choice is None) != (answer is None), "제안 선택 또는 직접 입력 중 하나를 제출하세요.", "invalid")
    kind, value = ("choice", text(choice)) if choice is not None else ("text", text(answer))
    if kind == "choice":
        require(value in decision["options"], "등록된 제안을 선택하세요.", "invalid")
    require(not decision["context"].get("superseded_by"), "새 결정 요청으로 교체되었습니다.")
    require(not decision["context"].get("closed"), "답하지 않고 닫은 질문입니다.")
    if decision["answered_at"]:
        require((kind, value) == (decision["answer_kind"], decision["answer"]), "이미 다른 답변이 저장되어 있습니다.")
        return decision

    s.db.execute("""UPDATE decisions SET answer=?,answer_kind=?,answered_at=?,delivery=?
                    WHERE id=?""", (value, kind, now(), "queued" if decision["po_chat_url"] else "local", id))
    saved = show(s, id)
    from .sessions import sync_questions
    sync_questions(s, saved["context"]["task_id"])
    return saved


def retry(s, id):
    decision = show(s, id)
    require(decision["answered_at"], "답변을 먼저 제출하세요.")
    require(not decision["context"].get("superseded_by"), "새 결정 요청으로 교체되었습니다.")
    require(not decision["context"].get("closed"), "세션에 보내지 않기로 하고 닫은 질문입니다.")
    s.db.execute("UPDATE decisions SET delivery='queued',delivery_error=NULL WHERE id=? AND delivery='failed'", (id,))
    return show(s, id)


def close(s, id, reason, answer=None):
    """Close a question without sending anything to the session that asked.

    An answer given elsewhere, such as in the chat, can be recorded. An answer saved here
    that has not reached the session stops being delivered.
    """
    decision = show(s, id)
    reason = text(reason)
    answer = text(answer) if answer is not None else None
    context = decision["context"]
    require(not context.get("superseded_by"), "새 결정 요청으로 교체되었습니다.")
    if context.get("closed"):
        require(context["closed"]["reason"] == reason, "이미 다른 사유로 닫은 질문입니다.")
        require(answer is None or answer == decision["answer"], "이미 다른 답변을 기록하고 닫은 질문입니다.")
        return decision
    if decision["answered_at"]:
        require(answer is None or answer == decision["answer"], "이미 다른 답변이 저장되어 있습니다.")
        require(decision["delivery"] != "delivered", "이미 세션에 전달한 답변입니다.")
    _close(s, decision, reason, answer)
    from .sessions import sync_questions
    sync_questions(s, context["task_id"])
    return show(s, id)


def _close(s, decision, reason, answer=None):
    context = dict(decision["context"], closed={"reason": reason, "at": now()})
    if decision["answered_at"] or answer is None:
        # A send in flight finishes as 'local' too: the worker only marks rows still queued.
        s.db.execute("""UPDATE decisions SET context=?,delivery_error=NULL,
                        delivery=CASE WHEN delivery IN ('queued','failed') THEN 'local' ELSE delivery END
                        WHERE id=?""", (dump(context), decision["id"]))
    else:
        kind = "choice" if answer in decision["options"] else "text"
        s.db.execute("""UPDATE decisions SET context=?,answer=?,answer_kind=?,answered_at=?,
                        delivery='local',delivery_error=NULL WHERE id=?""",
                     (dump(context), answer, kind, now(), decision["id"]))


def close_open(s, task_ids, reason):
    """Close the open questions of cards that are finished or deleted. Nothing is sent."""
    for task_id in task_ids:
        for row in s.rows("""SELECT * FROM decisions WHERE json_extract(context,'$.task_id')=?
                             AND json_extract(context,'$.superseded_by') IS NULL
                             AND json_extract(context,'$.closed') IS NULL
                             AND (answered_at IS NULL OR delivery IN ('queued','failed'))""", task_id):
            _close(s, record(row), reason)


def request_for(decision):
    context = decision["context"]
    agent_id = CHAT_URL.fullmatch(decision["po_chat_url"])[2]
    content = {"decision_id": decision["id"], **context,
               "question": decision["question"], "impact": decision["impact"],
               "answer_kind": decision["answer_kind"], "answer": decision["answer"]}
    return {
        "op": "decision", "agent_id": agent_id,
        "chat_url": decision["po_chat_url"], "message_id": decision["id"],
        "prompt": ("작업 보드에 사용자 결정이 저장되었습니다. 아래 결정과 참조를 확인하고, "
                   "이 대화에서 해당 카드 작업을 이어가세요. "
                   "같은 decision_id는 한 번만 반영하세요.\n" + dump(content)),
    }
