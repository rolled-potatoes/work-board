import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from board import mcp
from board.api import invoke
from board.db import BoardError, Store
from board.decisions import request_for
from board.worker import deliver_decision, pending

A, B = "paseo://h/host/agent/a", "paseo://h/host/agent/b"


class SessionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "board.db"
        self.store = Store(self.path)
        self.addCleanup(self.store.db.close)
        self.project = self.call("project.create", title="프로젝트")["id"]

    def call(self, operation, **args):
        return invoke(self.store, operation, args, wake=False)

    def card(self, title="카드", **fields):
        return self.call("task.create", project_id=self.project, title=title, **fields)["id"]

    def attached(self):
        id = self.card()
        self.call("task.attach", id=id, chat_url=A)
        return id

    def status(self, id):
        return self.call("task.show", id=id)["status"]

    def report(self, id, chat_url=A, **fields):
        return self.call("task.report", **{**dict(id=id, chat_url=chat_url, playbook="기능 개발", step="1/11 요구사항",
                                                   done="범위 정리", next="설계"), **fields})

    def ask(self, id, key="q", chat_url=A):
        return self.call("decision.register", request_id=key, task_id=id, question="어떻게 할까요?", impact="영향",
                         recommendation="가", po_chat_url=chat_url, options=["가", "나"])

    def deliver(self, id, reply=None, error=None):
        def exchange(request):
            self.sent.append(request)
            if error:
                raise BoardError(error)
            if reply:
                reply()
            return {"chat_url": request["chat_url"], "delivered": True}
        self.sent = getattr(self, "sent", [])
        with patch("board.worker.exchange", exchange):
            deliver_decision(self.store, id)

    def test_attach_starts_work_without_a_run_grade_or_model(self):
        id = self.card()
        flow = self.call("task.attach", id=id, chat_url=A)["flow"]
        self.assertEqual((self.status(id), flow["session"]["chat_url"]), ("running", A))
        self.assertEqual(self.call("task.show", id=id)["runs"], [])
        self.assertFalse(pending(self.store))
        self.assertEqual(len(self.call("task.attach", id=id, chat_url=A)["flow"]["sessions"]), 1)
        with self.assertRaisesRegex(BoardError, "다른 메인 세션"):
            self.call("task.attach", id=id, chat_url=B)
        with self.assertRaises(BoardError):
            self.call("task.attach", id=self.card(), chat_url="https://example.com")

    def test_reports_append_and_identical_retry_is_one_report(self):
        id = self.attached()
        first = self.report(id, evidence="테스트", remaining="없음")
        self.assertEqual(self.report(id, evidence="테스트", remaining="없음")["id"], first["id"])
        self.report(id, step="2/11 설계")
        flow = self.call("task.show", id=id)["flow"]
        self.assertEqual([r["step"] for r in flow["reports"]], ["2/11 설계", "1/11 요구사항"])
        self.assertEqual(flow["reports"][1]["evidence"], "테스트")
        summary = self.call("task.list", project_id=self.project)[0]["flow"]
        self.assertEqual((summary["report"]["step"], summary["last_at"]), ("2/11 설계", flow["reports"][0]["created_at"]))
        self.assertNotIn("reports", summary)
        for bad in ({"done": " "}, {"chat_url": B}):
            with self.assertRaises(BoardError):
                self.report(id, **bad)

    def test_question_waits_for_the_user_and_the_answer_returns_once(self):
        id = self.attached()
        with self.assertRaisesRegex(BoardError, "현재 메인 세션"):
            self.ask(id, chat_url=B)
        q1, q2 = self.ask(id, "q1"), self.ask(id, "q2")
        self.assertEqual(self.status(id), "awaiting")
        self.call("decision.answer", id=q1["id"], choice="가")
        self.assertEqual(self.status(id), "awaiting")
        self.call("decision.answer", id=q2["id"], answer="다")
        self.assertEqual(self.status(id), "running")
        self.deliver(q1["id"])
        row = next(d for d in self.call("decision.list") if d["id"] == q1["id"])
        self.assertEqual((row["delivery"], len(self.sent), self.sent[0]["message_id"]), ("delivered", 1, q1["id"]))
        self.assertIn("카드 작업을 이어가세요", request_for(row)["prompt"])
        self.assertEqual(self.ask(id, "q1")["id"], q1["id"])
        self.assertEqual(self.status(id), "running")

    def test_handoff_moves_unfinished_decisions_and_closes_the_old_session(self):
        id = self.attached()
        self.report(id)
        open_, queued, failed, sent = (self.ask(id, k) for k in ("open", "queued", "failed", "sent"))
        for item in (queued, failed, sent):
            self.call("decision.answer", id=item["id"], choice="가")
        self.deliver(sent["id"])
        self.deliver(failed["id"], error="닫힌 대화")
        with self.assertRaisesRegex(BoardError, "현재 메인 세션"):
            self.call("task.handoff", id=id, from_chat_url=B, chat_url=A)
        flow = self.call("task.handoff", id=id, from_chat_url=A, chat_url=B)["flow"]
        self.assertEqual((flow["session"]["chat_url"], len(flow["sessions"]), len(flow["reports"])), (B, 2, 1))
        rows = {d["id"]: d for d in self.call("decision.list")}
        self.assertEqual([rows[d["id"]]["po_chat_url"] for d in (open_, queued, failed, sent)], [B, B, B, A])
        self.assertEqual([rows[d["id"]]["delivery"] for d in (queued, failed, sent)], ["queued", "queued", "delivered"])
        with self.assertRaisesRegex(BoardError, "현재 메인 세션"):
            self.report(id)
        self.report(id, chat_url=B)
        # A repeated handoff request keeps the same session.
        self.assertEqual(len(self.call("task.handoff", id=id, from_chat_url=A, chat_url=B)["flow"]["sessions"]), 2)

    def test_every_conversation_of_a_card_leads_to_it_the_current_one_first(self):
        self.assertEqual(self.call("board.chats"), [])
        old = self.attached()
        self.report(old, step="3/11 작업 분할", next="구현")
        self.call("task.handoff", id=old, from_chat_url=A, chat_url=B)
        self.call("task.finish", id=old)
        now = self.card("지금 카드")
        self.call("task.attach", id=now, chat_url=B)
        self.ask(now, chat_url=B)
        self.card("세션 없는 카드")
        rows = self.call("board.chats")
        self.assertEqual([(r["chat_url"], r["task_id"], r["current"], r["status"]) for r in rows if r["chat_url"] == B],
                         [(B, now, True, "awaiting"), (B, old, False, "done")])
        before, = [r for r in rows if r["chat_url"] == A]
        self.assertEqual((before["task_id"], before["current"], before["step"], before["next"], before["archived"]),
                         (old, False, "3/11 작업 분할", "구현", False))
        self.call("project.archive", id=self.project)
        self.assertTrue(all(r["archived"] for r in self.call("board.chats")))

    def test_answer_in_flight_during_handoff_still_reaches_the_new_session(self):
        id = self.attached()
        q = self.ask(id)
        self.call("decision.answer", id=q["id"], choice="가")
        self.deliver(q["id"], reply=lambda: self.call("task.handoff", id=id, from_chat_url=A, chat_url=B))
        row = self.call("decision.list")[0]
        self.assertEqual((row["delivery"], row["po_chat_url"]), ("queued", B))
        self.deliver(q["id"])
        self.assertEqual([r["chat_url"] for r in self.sent], [A, B])
        self.assertEqual(self.call("decision.list")[0]["delivery"], "delivered")

    def test_failed_delivery_is_kept_shown_and_not_retried_by_itself(self):
        id = self.attached()
        q = self.ask(id)
        self.call("decision.answer", id=q["id"], choice="가")
        self.deliver(q["id"], error="닫힌 대화")
        self.assertFalse(pending(self.store))
        self.assertEqual(self.call("decision.list")[0]["answer"], "가")
        for flow in (self.call("task.show", id=id)["flow"], self.call("task.list", project_id=self.project)[0]["flow"]):
            self.assertEqual(flow["delivery_error"], "닫힌 대화")

    def test_hold_resume_and_finish_belong_to_the_user(self):
        id = self.attached()
        self.assertEqual(self.call("task.hold", id=id, reason="일정 조정")["flow"]["hold"]["reason"], "일정 조정")
        self.assertEqual(self.status(id), "running")
        with self.assertRaisesRegex(BoardError, "보류"):
            self.call("task.finish", id=id)
        self.assertIsNone(self.call("task.resume", id=id)["flow"]["hold"])
        q = self.ask(id)
        self.call("decision.answer", id=q["id"], choice="가")
        done = self.call("task.finish", id=id)
        self.assertEqual((done["status"], done["flow"]["session"]), ("done", None))
        self.assertEqual(self.call("task.finish", id=id)["status"], "done")
        for attempt in (lambda: self.report(id), lambda: self.ask(id, "late"),
                        lambda: self.call("task.attach", id=id, chat_url=B)):
            with self.assertRaises(BoardError):
                attempt()
        names = {t["name"] for t in mcp.response({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, self.store, None)["result"]["tools"]}
        self.assertTrue({"task_attach", "task_handoff", "task_report"} <= names)
        self.assertFalse({"task_hold", "task_resume", "task_finish"} & names)
        reply = mcp.response({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                              "params": {"name": "task_finish", "arguments": {"id": id}}}, self.store, None)
        self.assertIn("error", reply)

    def test_a_card_starts_after_the_cards_it_and_its_parent_depend_on(self):
        first, parent = self.card("먼저"), self.card("상위")
        child = self.card("하위", parent_id=parent)
        self.call("task.depend", id=parent, after=[first])
        for id in (parent, child):
            with self.assertRaisesRegex(BoardError, "선행"):
                self.call("task.attach", id=id, chat_url=A)
        self.call("task.finish", id=first)
        self.call("task.attach", id=child, chat_url=A)
        with self.assertRaisesRegex(BoardError, "시작한 카드"):
            self.call("task.depend", id=child, after=[])

    def test_parent_finishes_after_its_children_and_work_without_a_session_can_be_closed(self):
        parent = self.card("상위")
        one, two = (self.card(t, parent_id=parent) for t in ("하나", "둘"))
        self.call("task.attach", id=one, chat_url=A)
        for id in (one, two):
            with self.assertRaisesRegex(BoardError, "하위 카드"):
                self.call("task.finish", id=parent)
            self.call("task.finish", id=id)
        self.assertEqual(self.call("task.finish", id=parent)["status"], "done")
        with self.assertRaises(BoardError):
            self.card("늦은 하위", parent_id=parent)

    def test_the_card_can_be_edited_while_a_question_waits(self):
        id = self.attached()
        self.ask(id)
        self.assertEqual(self.call("task.edit", id=id, spec="보완")["status"], "awaiting")

    def test_finishing_during_a_failing_send_leaves_no_warning(self):
        id = self.attached()
        q = self.ask(id)
        self.call("decision.answer", id=q["id"], choice="가")
        def fail():
            self.call("task.finish", id=id)
            raise BoardError("닫힌 대화")
        self.deliver(q["id"], reply=fail)
        self.assertEqual(self.call("decision.list")[0]["delivery"], "local")
        self.assertIsNone(self.call("task.show", id=id)["flow"]["delivery_error"])

    def test_deleting_the_only_child_keeps_the_parent_session_status(self):
        parent = self.card("상위")
        child = self.card("하위", parent_id=parent)
        self.call("task.attach", id=parent, chat_url=A)
        self.call("task.delete", id=child)
        self.assertEqual(self.status(parent), "running")

    def test_questions_from_before_the_session_or_an_older_build_do_not_strand_the_card(self):
        id = self.card()
        before = self.ask(id, "before", chat_url=B)
        self.call("task.attach", id=id, chat_url=A)
        self.assertEqual(self.status(id), "awaiting")
        mine = self.ask(id, "mine")
        self.call("decision.answer", id=mine["id"], choice="가")
        self.assertEqual(self.status(id), "awaiting")
        self.call("decision.answer", id=before["id"], choice="가")
        self.assertEqual(self.status(id), "running")
        # An older process answers without the new status rule. The next report repairs the card.
        late = self.ask(id, "late")
        self.store.db.execute("UPDATE decisions SET answer='가',answer_kind='choice',answered_at='2026-12-17T00:00:00.000+00:00' WHERE id=?", (late["id"],))
        self.assertEqual(self.status(id), "awaiting")
        self.report(id)
        self.assertEqual(self.status(id), "running")

    def test_finishing_cancels_undelivered_answers(self):
        id = self.attached()
        queued, failed = self.ask(id, "queued"), self.ask(id, "failed")
        for item in (queued, failed):
            self.call("decision.answer", id=item["id"], choice="가")
        self.deliver(failed["id"], error="닫힌 대화")
        self.assertIsNone(self.call("task.finish", id=id)["flow"]["delivery_error"])
        self.assertFalse(pending(self.store))
        self.assertEqual({d["answer"] for d in self.call("decision.list")}, {"가"})

    def test_finishing_or_deleting_closes_open_questions_without_a_message(self):
        id, gone = self.attached(), self.card("폐기")
        self.call("task.attach", id=gone, chat_url=B)
        open_q, answered = self.ask(id, "open"), self.ask(id, "answered")
        self.call("decision.answer", id=answered["id"], choice="가")
        self.deliver(answered["id"])
        left = self.ask(gone, "left", chat_url=B)
        queued = self.ask(gone, "queued", chat_url=B)
        self.call("decision.answer", id=queued["id"], choice="가")

        self.assertEqual(self.call("task.finish", id=id)["status"], "done")
        self.call("task.delete", id=gone)
        rows = {d["id"]: d for d in self.call("decision.list")}
        for item, reason in ((open_q, "카드 완료"), (left, "카드 삭제"), (queued, "카드 삭제")):
            self.assertEqual(rows[item["id"]]["context"]["closed"]["reason"], reason)
            self.assertIn(rows[item["id"]]["delivery"], (None, "local"))
        self.assertIsNone(rows[open_q["id"]]["answer"])
        self.assertEqual(rows[queued["id"]]["answer"], "가")
        # A delivered answer keeps its record untouched.
        self.assertNotIn("closed", rows[answered["id"]]["context"])
        self.assertEqual(rows[answered["id"]]["delivery"], "delivered")
        self.assertFalse(pending(self.store))
        self.assertEqual(len(self.sent), 1)

    def test_closing_a_question_moves_the_card_on_without_a_message(self):
        id = self.attached()
        q = self.ask(id)
        self.assertEqual(self.status(id), "awaiting")
        closed = self.call("decision.close", id=q["id"], reason="채팅에서 답함", answer="가로 진행")
        self.assertEqual(self.status(id), "running")
        self.assertEqual((closed["answer"], closed["delivery"]), ("가로 진행", "local"))
        self.assertFalse(pending(self.store))
        self.call("task.handoff", id=id, from_chat_url=A, chat_url=B)
        self.assertFalse(pending(self.store))

    def test_an_answer_on_a_held_card_tells_the_session_to_wait(self):
        id = self.attached()
        q = self.ask(id)
        self.call("task.hold", id=id, reason="일정 조정")
        self.call("decision.answer", id=q["id"], choice="가")
        self.deliver(q["id"])
        self.assertIn("보류한 카드입니다(일정 조정)", self.sent[0]["prompt"])

    def test_existing_version_8_database_gains_tables_without_a_version_change(self):
        id = self.attached()
        for table in ("task_reports", "task_holds", "task_sessions"):
            self.store.db.execute(f"DROP TABLE {table}")
        with Store(self.path) as reopened:
            self.assertEqual(reopened.one("PRAGMA user_version")["user_version"], 8)
            self.assertIsNone(invoke(reopened, "task.show", {"id": id}, wake=False)["flow"])
            indexes = {r["name"] for r in reopened.rows("SELECT name FROM sqlite_master WHERE type='index'")}
            self.assertTrue({"idx_task_sessions_task", "idx_tasks_parent", "idx_decisions_task", "idx_decisions_queued"} <= indexes)

    def test_read_operations_do_not_wake_worker(self):
        with patch("board.worker.wake_worker") as wake:
            invoke(self.store, "board.counts", {}, wake=True)
            invoke(self.store, "board.kanban", {"period": "all"}, wake=True)
            invoke(self.store, "decision.list", {}, wake=True)
            wake.assert_not_called()
            invoke(self.store, "project.create", {"title": "쓰기"}, wake=True)
            wake.assert_called_once()

    def test_deleting_the_card_removes_its_sessions_and_reports(self):
        id = self.attached()
        self.report(id)
        self.call("task.hold", id=id)
        self.call("task.delete", id=id)
        for table in ("task_sessions", "task_reports", "task_holds"):
            self.assertEqual(self.store.rows(f"SELECT * FROM {table}"), [])


if __name__ == "__main__":
    unittest.main()
