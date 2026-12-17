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
        def exchange(_store, _executor, request):
            self.sent.append(request)
            if error:
                raise BoardError(error)
            if reply:
                reply()
            return {"chat_url": request["chat_url"], "delivered": True}
        self.sent = getattr(self, "sent", [])
        with patch("board.worker.exchange_for_chat", exchange):
            deliver_decision(self.store, id)

    def test_attach_starts_work_without_a_run_grade_or_model(self):
        id = self.card()
        flow = self.call("task.attach", id=id, chat_url=A)["flow"]
        self.assertEqual((self.status(id), flow["session"]["chat_url"]), ("running", A))
        self.assertEqual(self.call("run.list", task_id=id), [])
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
        with self.assertRaisesRegex(BoardError, "답하지 않은 질문"):
            self.call("task.finish", id=id)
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

    def test_session_and_legacy_execution_do_not_mix_on_one_card(self):
        id = self.card(instruction="수행", acceptance="확인")
        self.call("task.attach", id=id, chat_url=A)
        for mode in ("manual", "plan", "delegate"):
            with self.assertRaisesRegex(BoardError, "메인 세션"):
                self.call("run.start", task_id=id, mode=mode)
        with self.assertRaises(BoardError):
            self.call("task.ready", id=id)
        self.assertFalse(self.call("task.show", id=id)["can_start_manual"])
        legacy = self.card(instruction="수행", acceptance="확인")
        self.call("run.start", task_id=legacy, mode="manual")
        with self.assertRaisesRegex(BoardError, "기존 실행"):
            self.call("task.attach", id=legacy, chat_url=A)
        self.assertIsNone(self.call("task.show", id=legacy)["flow"])
        # Legacy questions keep their own status rules.
        self.ask(legacy, "legacy", chat_url=B)
        self.assertEqual(self.status(legacy), "running")

    def test_dependencies_accept_a_finished_session_card(self):
        first = self.card()
        second = self.card("다음", instruction="수행", acceptance="확인")
        self.call("task.depend", id=second, after=[first])
        with self.assertRaisesRegex(BoardError, "선행"):
            self.call("task.attach", id=second, chat_url=B)
        self.call("task.attach", id=first, chat_url=A)
        self.report(first, evidence="확인함")
        self.call("task.finish", id=first)
        run = self.call("run.start", task_id=second, mode="manual")
        self.assertEqual(run["snapshot"]["predecessors"][0]["evidence"], "확인함")

    def test_one_family_uses_one_way_of_working(self):
        parent = self.card("상위", instruction="수행", acceptance="확인")
        one, two = (self.card(t, parent_id=parent, instruction="수행", acceptance="확인") for t in ("하나", "둘"))
        self.call("task.attach", id=one, chat_url=A)
        for card, mode in ((parent, "batch"), (two, "manual"), (two, "delegate"), (parent, "plan")):
            with self.assertRaisesRegex(BoardError, "메인 세션"):
                self.call("run.start", task_id=card, mode=mode)
        self.call("task.attach", id=two, chat_url=B)
        self.call("task.attach", id=parent, chat_url=A)
        with self.assertRaisesRegex(BoardError, "하위 카드"):
            self.call("task.finish", id=parent)
        self.call("task.finish", id=one)
        self.call("task.delete", id=two)
        self.ask(parent, "parent")
        self.assertEqual(self.status(parent), "awaiting")
        self.assertEqual(self.call("run.list", task_id=parent), [])
        other = self.card("기존 상위")
        child = self.card("기존 하위", parent_id=other, instruction="수행", acceptance="확인")
        sibling = self.card("새 하위", parent_id=other)
        self.call("run.start", task_id=child, mode="manual")
        for card in (other, sibling):
            with self.assertRaisesRegex(BoardError, "기존 실행"):
                self.call("task.attach", id=card, chat_url=A)

    def accept(self, id, result="기존 결과"):
        run = self.call("run.start", task_id=id, mode="manual")
        self.call("run.submit", id=run["id"], result=result, evidence="확인")
        self.call("run.review", id=run["id"], decision="accept", note="확인")

    def test_parent_of_finished_session_children_can_be_finished_and_followed(self):
        parent = self.card("상위", instruction="수행", acceptance="확인")
        follower = self.card("후속", instruction="수행", acceptance="확인")
        self.call("task.depend", id=follower, after=[parent])
        one, two, spare = (self.card(t, parent_id=parent, instruction="수행", acceptance="확인") for t in ("하나", "둘", "셋"))
        # A child accepted the old way leaves no open run, so a session may take its sibling.
        self.accept(one)
        self.call("task.attach", id=two, chat_url=A)
        self.report(two, done="세션 결과")
        with self.assertRaisesRegex(BoardError, "하위 카드"):
            self.call("task.finish", id=parent)
        self.call("task.finish", id=two)
        self.call("task.delete", id=spare)
        shown = self.call("task.show", id=parent)
        self.assertEqual((shown["runs"], shown["can_start_manual"], shown["session_family"]), ([], False, True))
        self.assertFalse(self.call("task.show", id=follower)["session_family"])
        self.assertEqual(self.call("task.finish", id=parent)["status"], "done")
        result = self.call("run.start", task_id=follower, mode="manual")["snapshot"]["predecessors"][0]["result"]
        self.assertIn("기존 결과", result)
        self.assertIn("세션 결과", result)
        with self.assertRaises(BoardError):
            self.call("task.finish", id=self.card("세션 없는 카드"))

    def test_older_build_run_beside_a_session_child_can_still_be_accepted(self):
        parent = self.card("상위")
        one, two = (self.card(t, parent_id=parent, instruction="수행", acceptance="확인") for t in ("하나", "둘"))
        self.call("task.attach", id=one, chat_url=A)
        with patch("board.sessions.require_legacy"):
            run = self.call("run.start", task_id=two, mode="manual")
        self.call("task.finish", id=one)
        self.call("run.submit", id=run["id"], result="둘", evidence="확인")
        self.call("run.review", id=run["id"], decision="accept", note="확인")
        self.assertEqual(self.call("run.list", task_id=parent), [])
        self.assertEqual(self.call("task.finish", id=parent)["status"], "done")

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

    def test_followers_receive_the_session_result_after_an_older_accepted_run(self):
        first = self.card(instruction="수행", acceptance="확인")
        second = self.card("다음", instruction="수행", acceptance="확인")
        self.call("task.depend", id=second, after=[first])
        run = self.call("run.start", task_id=first, mode="manual")
        self.call("run.submit", id=run["id"], result="OLD", evidence="확인")
        self.call("run.review", id=run["id"], decision="accept", note="확인", kind="result")
        question = self.call("decision.list")[0]
        self.call("decision.answer", id=question["id"], choice="수정 요청")
        self.call("task.attach", id=first, chat_url=A)
        self.report(first, done="NEW")
        self.call("task.finish", id=first)
        started = self.call("run.start", task_id=second, mode="manual")
        self.assertEqual(started["snapshot"]["predecessors"][0]["result"], "NEW")

    def test_finishing_cancels_undelivered_answers_and_rejects_a_run_from_an_older_build(self):
        id = self.attached()
        queued, failed = self.ask(id, "queued"), self.ask(id, "failed")
        for item in (queued, failed):
            self.call("decision.answer", id=item["id"], choice="가")
        self.deliver(failed["id"], error="닫힌 대화")
        self.store.db.execute("""INSERT INTO runs(id,task_id,mode,state,snapshot,created_at)
                                 VALUES('old',?,'manual','working','{}','2026-12-17')""", (id,))
        with self.assertRaisesRegex(BoardError, "기존 실행"):
            self.call("task.finish", id=id)
        self.store.db.execute("DELETE FROM runs WHERE id='old'")
        self.assertIsNone(self.call("task.finish", id=id)["flow"]["delivery_error"])
        self.assertFalse(pending(self.store))
        self.assertEqual({d["answer"] for d in self.call("decision.list")}, {"가"})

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

    def test_deleting_the_card_removes_its_sessions_and_reports(self):
        id = self.attached()
        self.report(id)
        self.call("task.hold", id=id)
        self.call("task.delete", id=id)
        for table in ("task_sessions", "task_reports", "task_holds"):
            self.assertEqual(self.store.rows(f"SELECT * FROM {table}"), [])


if __name__ == "__main__":
    unittest.main()
