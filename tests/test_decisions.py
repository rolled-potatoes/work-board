import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from board.api import invoke
from board.db import BoardError, Store
from board.worker import deliver_decision, pending


class DecisionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "board.db"
        self.store = Store(self.path)
        self.addCleanup(self.store.db.close)

    def call(self, operation, **args):
        return invoke(self.store, operation, args, wake=False)

    def fixture(self, name):
        project = self.call("project.create", title=f"프로젝트 {name}")
        card = self.call("task.create", project_id=project["id"], title=f"카드 {name}", instruction="수행", acceptance="확인")
        kwargs = dict(
            request_id=name, task_id=card["id"], question=f"질문 {name}",
            impact=f"영향 {name}", options=["유지", "변경"], recommendation="현행 유지로 일정 보호",
            po_chat_url=f"paseo://h/test-host/agent/po-{name}",
        )
        return kwargs, self.call("decision.register", **kwargs)

    def test_answers_are_saved_once_with_the_original_context(self):
        a_args, a = self.fixture("a")
        b_args, b = self.fixture("b")
        self.assertEqual(self.call("decision.register", **a_args)["id"], a["id"])
        with self.assertRaises(BoardError):
            self.call("decision.register", **{**a_args, "po_chat_url": b_args["po_chat_url"]})
        self.assertEqual([row["id"] for row in self.call("decision.list")], [b["id"], a["id"]])

        for invalid in ({"answer": " \t"}, {"choice": "다른 제안"}, {"answer": "유지", "choice": "유지"}):
            with self.assertRaises(BoardError):
                self.call("decision.answer", id=a["id"], **invalid)
        saved = self.call("decision.answer", id=a["id"], choice="유지")
        self.assertEqual(self.call("decision.answer", id=a["id"], choice="유지"), saved)
        with self.assertRaises(BoardError):
            self.call("decision.answer", id=a["id"], answer="바뀐 답변")
        self.call("decision.answer", id=b["id"], answer="  다음 주 적용  ")
        self.call("task.edit", id=a_args["task_id"], title="이름 변경")
        with Store(self.path) as reopened:
            rows = {row["id"]: row for row in invoke(reopened, "decision.list", {}, wake=False)}
        self.assertEqual(rows[a["id"]]["context"]["task_title"], "카드 a")
        self.assertEqual(rows[a["id"]]["answer_kind"], "choice")
        self.assertEqual(rows[b["id"]]["answer"], "다음 주 적용")

    def test_detail_is_preserved_and_part_of_registration_identity(self):
        args, old = self.fixture("old")
        detail = "현행은 기수 전체 수동 생성.\n제안은 교육생 한 명 자동 재생성."
        self.assertNotIn("detail", old["context"])
        self.assertEqual(self.call("decision.register", **args), old)
        with self.assertRaises(BoardError):
            self.call("decision.register", **args, detail=detail)
        args["request_id"] = "new"
        saved = self.call("decision.register", **args, detail=detail)
        self.assertEqual(self.call("decision.register", **args, detail=detail), saved)
        for extra in ({}, {"detail": "변경"}, {"detail": "  "}):
            with self.assertRaises(BoardError):
                self.call("decision.register", **args, **extra)
        self.assertEqual(self.call("decision.list"), [saved, old])
        answered = self.call("decision.answer", id=saved["id"], answer="저장 직후")
        self.assertEqual(answered["context"]["detail"], detail)

    def test_failed_delivery_reuses_destination_and_message_id(self):
        _, a = self.fixture("a")
        _, b = self.fixture("b")
        self.call("decision.answer", id=a["id"], choice="유지")
        self.call("decision.answer", id=b["id"], answer="다음 주")
        requests = []

        def send(request):
            requests.append(request)
            if len(requests) == 1:
                raise BoardError("응답 유실")
            return {"chat_url": request["chat_url"], "delivered": True}

        with patch("board.worker.exchange", side_effect=send):
            deliver_decision(self.store, a["id"])
            deliver_decision(self.store, b["id"])
            rows = {row["id"]: row for row in self.call("decision.list")}
            self.assertEqual(rows[a["id"]]["delivery"], "failed")
            self.assertEqual(rows[a["id"]]["answer"], "유지")
            self.assertEqual(rows[b["id"]]["delivery"], "delivered")
            self.assertFalse(pending(self.store))
            self.assertEqual(self.call("decision.retry", id=b["id"])["delivery"], "delivered")
            self.assertEqual(self.call("decision.retry", id=a["id"])["delivery"], "queued")
            deliver_decision(self.store, a["id"])

        self.assertEqual(requests[0], requests[2])
        self.assertEqual([req["agent_id"] for req in requests], ["po-a", "po-b", "po-a"])
        self.assertEqual([req["message_id"] for req in requests], [a["id"], b["id"], a["id"]])
        for request, item in zip(requests, (a, b, a)):
            self.assertEqual(request["op"], "decision")
            prompt = json.loads(request["prompt"].split("\n", 1)[1])
            self.assertEqual(prompt["task_id"], item["context"]["task_id"])
            self.assertEqual(prompt["question"], item["question"])

    def test_closing_sends_nothing_and_keeps_the_reason_and_time(self):
        _, a = self.fixture("a")
        _, b = self.fixture("b")
        _, c = self.fixture("c")
        for invalid in ({"reason": "  "}, {"reason": "폐기", "answer": " "}):
            with self.assertRaises(BoardError):
                self.call("decision.close", id=a["id"], **invalid)
        closed = self.call("decision.close", id=a["id"], reason="작업 폐기")
        self.assertIsNone(closed["answer"])
        self.assertIsNone(closed["delivery"])
        self.assertEqual(closed["context"]["closed"]["reason"], "작업 폐기")
        self.assertTrue(closed["context"]["closed"]["at"])
        self.assertEqual(self.call("decision.close", id=a["id"], reason="작업 폐기"), closed)
        for attempt in (lambda: self.call("decision.close", id=a["id"], reason="다른 사유"),
                        lambda: self.call("decision.answer", id=a["id"], choice="유지"),
                        lambda: self.call("decision.retry", id=a["id"])):
            with self.assertRaises(BoardError):
                attempt()

        # An answer given in the chat is recorded. A matching option counts as a choice.
        chat = self.call("decision.close", id=b["id"], reason="채팅에서 답함", answer="변경")
        self.assertEqual((chat["answer"], chat["answer_kind"], chat["delivery"]), ("변경", "choice", "local"))
        self.assertTrue(chat["answered_at"])

        # An answer that failed to arrive stops being retried. A delivered one cannot be closed.
        self.call("decision.answer", id=c["id"], answer="다음 주")
        with patch("board.worker.exchange", side_effect=BoardError("닫힌 대화")):
            deliver_decision(self.store, c["id"])
        with self.assertRaises(BoardError):
            self.call("decision.close", id=c["id"], reason="채팅에서 답함", answer="바뀐 답")
        stopped = self.call("decision.close", id=c["id"], reason="채팅에서 답함")
        self.assertEqual((stopped["answer"], stopped["delivery"], stopped["delivery_error"]), ("다음 주", "local", None))
        self.assertFalse(pending(self.store))

        _, d = self.fixture("d")
        self.call("decision.answer", id=d["id"], choice="유지")
        with patch("board.worker.exchange", side_effect=lambda r: {"chat_url": r["chat_url"], "delivered": True, "agent_id": r["agent_id"]}):
            deliver_decision(self.store, d["id"])
        with self.assertRaisesRegex(BoardError, "이미 세션에 전달"):
            self.call("decision.close", id=d["id"], reason="정리")

    def test_closing_after_the_worker_picked_the_answer_sends_nothing(self):
        _, a = self.fixture("a")
        self.call("decision.answer", id=a["id"], choice="유지")
        self.call("decision.close", id=a["id"], reason="채팅에서 답함")
        with patch("board.worker.exchange") as send:
            deliver_decision(self.store, a["id"])
        send.assert_not_called()
        self.assertEqual(self.call("decision.list")[0]["delivery"], "local")

    def test_a_send_in_flight_is_not_marked_delivered_after_closing(self):
        _, a = self.fixture("a")
        self.call("decision.answer", id=a["id"], choice="유지")

        def send(request):
            self.call("decision.close", id=a["id"], reason="채팅에서 답함")
            return {"chat_url": request["chat_url"], "delivered": True}

        with patch("board.worker.exchange", side_effect=send):
            deliver_decision(self.store, a["id"])
        row = self.call("decision.list")[0]
        self.assertEqual(row["delivery"], "local")
        self.assertTrue(row["delivered_at"])

    def test_deleting_a_project_closes_its_open_questions(self):
        args, a = self.fixture("a")
        project = self.call("task.show", id=args["task_id"])["project_id"]
        self.call("project.delete", id=project)
        self.assertEqual(self.call("decision.list")[0]["context"]["closed"]["reason"], "카드 삭제")

    def test_cannot_register_new_question_on_done_card_and_worker_logs_delivery(self):
        args, first = self.fixture("done")
        self.call("decision.answer", id=first["id"], choice="유지")
        stderr = io.StringIO()
        with patch("sys.stderr", stderr), patch("board.worker.exchange",
                   side_effect=[BoardError("일시 오류"), {"chat_url": first["po_chat_url"], "delivered": True}]):
            deliver_decision(self.store, first["id"])
            self.call("decision.retry", id=first["id"])
            deliver_decision(self.store, first["id"])
        logs = stderr.getvalue()
        self.assertIn("worker.failed", logs)
        self.assertIn("worker.delivered", logs)
        self.assertNotIn("카드 done", logs)

        self.call("task.finish", id=args["task_id"])
        # Existing request_id stays idempotent even after completion; a new one is rejected.
        self.assertEqual(self.call("decision.register", **args)["id"], first["id"])
        with self.assertRaisesRegex(BoardError, "완료한 카드"):
            self.call("decision.register", **{**args, "request_id": "new-after-done"})

        # A card finished after having a main session also returns the consistent done-card error.
        project = self.call("task.show", id=args["task_id"])["project_id"]
        attached = self.call("task.create", project_id=project, title="세션 카드")["id"]
        self.call("task.attach", id=attached, chat_url="paseo://h/test-host/agent/s1")
        self.call("task.finish", id=attached)
        with self.assertRaisesRegex(BoardError, "완료한 카드"):
            self.call("decision.register", **{**args, "task_id": attached, "request_id": "done-with-session",
                                               "po_chat_url": "paseo://h/test-host/agent/s1"})

    def test_runner_stream_rejects_non_dict_json_cleanly(self):
        from board.worker import RunnerStream
        class FakeProc:
            def __init__(self):
                self.stdin = io.StringIO()
                self.stdout = io.StringIO("null\n")
            def poll(self): return None
            def wait(self, timeout=None): return 0
            def terminate(self): pass
            def kill(self): pass
        stream = RunnerStream()
        stream.proc = FakeProc()
        with patch("selectors.DefaultSelector") as sel:
            sel.return_value.select.return_value = [object()]
            with self.assertRaisesRegex(BoardError, "형식"):
                stream.send({"op": "decision", "agent_id": "a"})


if __name__ == "__main__":
    unittest.main()
