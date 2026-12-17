"""Explicit PO questions and their durable answers and delivery state."""
import json
import re

from .db import dump, now, require, uid


SCHEMA = """CREATE TABLE decisions (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
    context TEXT NOT NULL, question TEXT NOT NULL, impact TEXT NOT NULL,
    options TEXT NOT NULL, recommendation TEXT NOT NULL, po_chat_url TEXT NOT NULL,
    created_at TEXT NOT NULL, answer TEXT, answer_kind TEXT, answered_at TEXT,
    delivery TEXT, delivery_error TEXT, delivered_at TEXT
)"""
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


def register(s, request_id, task_id, question, impact, options, recommendation, po_chat_url, run_id=None, *, detail=None, local=False):
    detail = text(detail) if detail is not None else None
    request_id, question, impact, recommendation = map(text, (request_id, question, impact, recommendation))
    options = [text(option) for option in options]
    require(options and len(set(options)) == len(options), "서로 다른 제안을 입력하세요.", "invalid")
    require((local and not po_chat_url) or CHAT_URL.fullmatch(po_chat_url), "기존 PO의 Paseo 대화 주소를 입력하세요.", "invalid")

    previous = s.one("SELECT * FROM decisions WHERE request_id=?", request_id)
    if previous:
        previous = record(previous)
        require(
            (previous["context"]["task_id"], previous["context"]["run_id"], previous["question"],
             previous["impact"], previous["options"], previous["recommendation"], previous["po_chat_url"],
             previous["context"].get("detail"))
            == (task_id, run_id, question, impact, options, recommendation, po_chat_url, detail),
            "같은 등록 키에 다른 질문 또는 연결 정보가 저장되어 있습니다.",
        )
        return previous

    from . import sessions
    by_session = sessions.check_question(s, task_id, po_chat_url)
    task = s.task(task_id)
    project = s.project(task["project_id"])
    if run_id is not None:
        require(s.run(run_id)["task_id"] == task_id, "이 카드의 실행을 지정하세요.", "invalid")
    context = {
        "project_id": project["id"], "project_title": project["title"],
        "task_id": task["id"], "task_title": task["title"],
        "task_revision": task["revision"], "run_id": run_id,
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


def answer(s, id, choice=None, answer=None, reason=None):
    decision = show(s, id)
    require((choice is None) != (answer is None), "제안 선택 또는 직접 입력 중 하나를 제출하세요.", "invalid")
    kind, value = ("choice", text(choice)) if choice is not None else ("text", text(answer))
    if kind == "choice":
        require(value in decision["options"], "등록된 제안을 선택하세요.", "invalid")
    require(not decision["context"].get("superseded_by"), "새 결정 요청으로 교체되었습니다.")
    if reason is not None:
        reason = text(reason)
        require("completion" in decision["context"], "완료 결정에만 사유를 추가할 수 있습니다.")
    if decision["answered_at"]:
        require(decision["context"].get("reason") == reason, "이미 다른 사유가 저장되어 있습니다.")
        require((kind, value) == (decision["answer_kind"], decision["answer"]), "이미 다른 답변이 저장되어 있습니다.")
        return decision

    if reason:
        s.db.execute("UPDATE decisions SET context=? WHERE id=?", (dump(dict(decision["context"], reason=reason)), id))
    s.db.execute("""UPDATE decisions SET answer=?,answer_kind=?,answered_at=?,delivery=?
                    WHERE id=?""", (value, kind, now(), "queued" if decision["po_chat_url"] else "local", id))
    saved = show(s, id)
    from .completion import apply_answer
    apply_answer(s, saved)
    if saved["context"].get("main_session"):
        from .sessions import sync_questions
        sync_questions(s, saved["context"]["task_id"])
    return saved


def retry(s, id):
    decision = show(s, id)
    require(decision["answered_at"], "답변을 먼저 제출하세요.")
    require(not decision["context"].get("superseded_by"), "새 결정 요청으로 교체되었습니다.")
    s.db.execute("UPDATE decisions SET delivery='queued',delivery_error=NULL WHERE id=? AND delivery='failed'", (id,))
    return show(s, id)


def request_for(decision):
    context = decision["context"]
    agent_id = CHAT_URL.fullmatch(decision["po_chat_url"])[2]
    content = {"decision_id": decision["id"], **context,
               "question": decision["question"], "impact": decision["impact"],
               "answer_kind": decision["answer_kind"], "answer": decision["answer"]}
    instructions = ""
    if "completion" in context:
        instructions = (" run_show와 task_show에서 현재 결정 ID·실행·대상을 다시 확인하세요. "
                        "기존 PR·대상 ref를 먼저 조회하고 승인한 방식만 수행하세요. PR 생성은 병합 권한이 아닙니다. "
                        "run_verifyCompletion에 결정 ID와 대상 순서의 pr_urls를 보내 실제 반영을 확인하세요. "
                        "조회 실패는 대기하고 같은 PR을 다시 조회하세요. 수정 요청은 재검수하고 보류는 재개까지 기다리세요.")
    return {
        "op": "decision", "run_id": context["run_id"], "agent_id": agent_id,
        "chat_url": decision["po_chat_url"], "message_id": decision["id"],
        "prompt": ("작업 보드에 사용자 결정이 저장되었습니다. 아래 결정과 참조를 확인하고, "
                   + ("이 대화에서 해당 카드 작업을 이어가세요. " if context.get("main_session")
                      else "이 대화에서 해당 카드의 기존 오케스트레이션을 이어가세요. ") +
                   "같은 decision_id는 한 번만 반영하세요." + instructions + "\n" + dump(content)),
    }
