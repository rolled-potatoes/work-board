import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from board.api import invoke
from board.db import BoardError, Store
from board import mcp
from board.decisions import request_for
from board.worker import apply_reply, deliver_decision, pending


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
        run = self.call("run.start", task_id=card["id"], mode="manual")
        kwargs = dict(
            request_id=name, task_id=card["id"], run_id=run["id"], question=f"질문 {name}",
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
        with self.assertRaises(BoardError):
            self.call("decision.register", **{**a_args, "request_id": "invalid", "run_id": b_args["run_id"]})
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
        self.assertEqual(rows[b["id"]]["context"]["run_id"], b_args["run_id"])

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

        def send(executor, request):
            self.assertEqual(executor, "paseo")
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
            self.assertEqual(prompt["run_id"], item["context"]["run_id"])
            self.assertEqual(prompt["question"], item["question"])

    def planning_card(self):
        project = self.call("project.create", title="기획 검토 시험")
        task = self.call("task.create", project_id=project["id"], title="검토할 업무",
                         grade="C", instruction="합의 범위 구현", acceptance="검토본과 일치")
        run = self.call("run.start", task_id=task["id"], mode="plan")
        return task, run

    def review_args(self, task, run):
        return dict(
            request_id=f"planning-review:{task['id']}:r{task['revision']}",
            task_id=task["id"], run_id=run["id"],
            question=f"[기획 검토] {task['title']} · 판본 {task['revision']} — 착수할까요?",
            impact="검토본 저장 후 배정합니다. 승인하면 배정, 수정하면 재검토, 보류하면 대기합니다.",
            options=["착수 승인", "수정 요청", "보류"], recommendation="검토한 범위로 착수",
            po_chat_url=f"paseo://h/test-host/agent/{run['id']}",
        )

    def plan_tool(self, run, name, **args):
        packet = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                  "params": {"name": name, "arguments": args}}
        with patch("board.worker.wake_worker"):
            result = mcp.response(packet, self.store, run["id"])["result"]
        return result

    def test_running_plan_registers_after_create_reply_and_reuses_snapshot(self):
        task, run = self.planning_card()
        args = self.review_args(task, run)
        args["detail"] = "착수 승인 시 배정합니다.\n수정 요청 시 재검토하고 보류 시 기다립니다."
        self.assertIsNone(run["chat_url"])
        self.assertTrue(self.plan_tool(run, "decision_register", **args)["isError"])
        job = self.store.one("SELECT * FROM jobs WHERE run_id=?", run["id"])
        phase = apply_reply(self.store, job, {"agent_id": run["id"], "chat_url": args["po_chat_url"]})
        self.assertEqual(phase, "done")
        linked = json.loads(self.plan_tool(run, "run_show", id=run["id"])["content"][0]["text"])
        self.assertEqual(linked["chat_url"], args["po_chat_url"])
        self.assertTrue(self.plan_tool(run, "decision_list")["isError"])
        self.assertTrue(self.plan_tool(run, "decision_register",
                                      **{**args, "po_chat_url": "paseo://h/test-host/agent/secretary"})["isError"])

        def register():
            return json.loads(self.plan_tool(run, "decision_register", **args)["content"][0]["text"])

        original = register()
        self.assertEqual(register(), original)
        self.assertEqual(self.call("decision.list"), [original])
        self.assertEqual(original["context"]["task_revision"], task["revision"])
        self.assertEqual(original["po_chat_url"], linked["chat_url"])
        self.assertEqual(original["context"]["detail"], args["detail"])
        self.assertTrue(self.plan_tool(run, "decision_register",
                                      **{**args, "detail": "다른 검토 내용"})["isError"])

        saved = self.call("decision.answer", id=original["id"], choice="수정 요청")
        self.assertEqual(register(), saved)
        changed = self.call("task.edit", id=task["id"], acceptance="변경된 인수조건")
        self.assertEqual(register()["context"]["task_revision"], task["revision"])
        self.assertEqual(len(self.call("decision.list")), 1)
        self.assertEqual(self.store.history(task["id"])[0]["mode"], "plan")
        args = self.review_args(changed, run)
        replacement = register()
        latest = [d for d in self.call("decision.list") if d["context"]["task_revision"] == changed["revision"]]
        self.assertEqual(latest, [replacement])
        self.assertNotEqual(original["id"], replacement["id"])
        self.assertEqual(replacement["answer"], None)

    def test_answer_keeps_original_context_and_only_explicit_dispatch_creates_work(self):
        task, run = self.planning_card()
        args = self.review_args(task, run)
        old = self.call("decision.register", **args)
        other_task, other_run = self.planning_card()
        other = self.call("decision.register", **self.review_args(other_task, other_run))
        revised = self.call("task.edit", id=task["id"], acceptance="승인 범위가 변경됨")
        current = self.call("decision.register", **self.review_args(revised, run))

        for decision in (other, old, current):
            saved = self.call("decision.answer", id=decision["id"], choice="착수 승인")
            delivery = request_for(saved)
            payload = json.loads(delivery["prompt"].split("\n", 1)[1])
            self.assertEqual(delivery["chat_url"], decision["po_chat_url"])
            self.assertEqual((payload["task_id"], payload["task_revision"], payload["decision_id"]),
                             (decision["context"]["task_id"], decision["context"]["task_revision"], decision["id"]))
            self.assertEqual([r["mode"] for r in self.store.history(task["id"])], ["plan"])
        for mode in ("manual", "delegate", "batch"):
            self.assertTrue(self.plan_tool(run, "run_start", task_id=task["id"], mode=mode)["isError"])

        recorded = self.call("task.edit", id=task["id"], decisions=f"판본 {revised['revision']} 승인 {current['id']}")
        dispatch = dict(task_id=task["id"], mode="delegate", expected_revision=recorded["revision"],
                        request_id=f"approved-{current['id']}")
        first = self.call("run.start", **dispatch)
        self.assertEqual(self.call("run.start", **dispatch)["id"], first["id"])
        self.assertEqual(first["snapshot"]["task"]["acceptance"], revised["acceptance"])
        self.assertEqual([r["id"] for r in self.store.history(task["id"]) if r["mode"] != "plan"], [first["id"]])

    def test_v3_upgrade_preserves_original_run(self):
        args, _ = self.fixture("old")
        self.store.db.execute("DROP TABLE decisions")
        self.store.db.execute("PRAGMA user_version=3")
        with Store(self.path) as upgraded:
            self.assertEqual(upgraded.run(args["run_id"])["task_id"], args["task_id"])
            self.assertEqual(invoke(upgraded, "decision.list", {}, wake=False), [])
