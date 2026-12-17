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


if __name__ == "__main__":
    unittest.main()
