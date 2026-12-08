import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from board import models, worker
from board.api import invoke
from board.db import BoardError, Store


class ModelAssignments(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.s = Store(Path(temp.name) / "models.db")
        self.addCleanup(self.s.db.close)
        self.catalog = self.enterContext(patch.object(models, "host_catalog"))
        self.catalog.return_value = {
            "cwd": str(Path(temp.name).resolve()),
            "models": [{"provider": "codex", "model": model, "efforts": ["medium", "high", "xhigh"]}
                       for model in ("gpt-6.2-astra", "gpt-6.2-sol")], "errors": []}
        self.project = self.call("project.create", title="검증", cwd=temp.name)["id"]

    def call(self, name, actor=None, **args):
        return invoke(self.s, name, args, actor=actor, wake=False)

    def card(self, grade="B", **args):
        return self.call("task.create", project_id=self.project, title="배정", instruction="수행",
                         acceptance="확인", grade=grade, **args)["id"]

    def plan(self, card):
        run = self.call("run.start", task_id=card, mode="plan")
        self.s.db.execute("UPDATE runs SET chat_url=?,agent_id=id WHERE id=?", ("paseo://h/test/agent/"+run["id"], run["id"]))
        return run["id"]

    def test_settings_are_scoped_and_stale_edit_is_rejected(self):
        original = self.call("project.modelPolicy", id=self.project)
        self.assertEqual({k:v[0] for k,v in original["cells"].items()}, models.DEFAULTS)
        second = self.call("project.create", title="다른 프로젝트")["id"]
        candidates = [models.ASTRA+"high", models.SOL+"medium"]
        updated = self.call("project.editModels", id=self.project, cell="B.worker", candidates=candidates, expected_revision=1)
        self.assertEqual(updated["cells"], {**original["cells"],"B.worker":candidates})
        self.assertEqual(self.call("project.modelPolicy", id=second), original)
        with self.assertRaises(BoardError):
            self.call("project.editModels", id=self.project, cell="C.worker", candidates=candidates, expected_revision=1)

    def test_catalog_errors_and_withdrawn_or_unconfirmed_effort_preserve_saved_policy(self):
        args = dict(id=self.project, cell="D.worker", candidates=[models.SOL+"high"], expected_revision=1)
        self.call("project.editModels", **args)
        before = self.call("project.modelPolicy", id=self.project)
        self.catalog.return_value["models"][1]["efforts"] = []
        with self.assertRaisesRegex(BoardError, "지원하지 않는"):
            self.call("project.editModels", **dict(args, expected_revision=2))
        self.catalog.return_value["errors"] = [{"provider":"codex", "message":"timeout"}]
        with self.assertRaisesRegex(BoardError, "목록 조회 실패"):
            self.call("project.editModels", **dict(args, expected_revision=2))
        self.assertEqual(self.call("project.modelPolicy", id=self.project), before)

    def test_direct_delegate_requests_po_once_and_resumes_only_after_choice(self):
        card = self.card()
        plan = self.plan(card)
        self.call("project.editModels", id=self.project, cell="B.worker",
                  candidates=[models.SOL+"medium",models.ASTRA+"high"], expected_revision=1)
        args = dict(task_id=card, mode="delegate", request_id="dispatch")
        for _ in range(2):
            self.assertTrue(self.call("run.start", **args)["pending_choice"])
        self.assertEqual(len(self.s.rows("SELECT * FROM model_waits")), 1)
        self.assertEqual(len(self.s.history(card)), 1)
        choose = dict(task_id=card, purpose="worker", choice=models.ASTRA+"high", reason="부분 실패를 검토합니다.",
                      expected_revision=1,policy_revision=2)
        with self.assertRaises(BoardError):
            self.call("task.chooseModel",actor=self.plan(self.card()), **choose)
        with self.assertRaises(BoardError):
            self.call("task.chooseModel",actor=plan, **dict(choose,choice=models.SOL+"ultra"))
        self.assertIsNone(self.s.active(card))
        selected = self.call("task.chooseModel",actor=plan, **choose)
        run = self.call("run.start", **args)
        self.assertEqual(run["snapshot"]["model_selection"],selected)
        self.assertEqual(self.s.rows("SELECT * FROM model_waits"), [])
        self.call("project.editModels",id=self.project,cell="B.worker",candidates=[models.SOL+"medium"],expected_revision=2)
        self.assertEqual(self.call("run.start", **args)["snapshot"]["model_selection"],selected)

    def test_unsupported_stops_outbox_and_explicit_replacement_preserves_attempt(self):
        card = self.card()
        run = self.call("run.start",task_id=card,mode="delegate")
        job = self.s.one("SELECT * FROM jobs WHERE run_id=?",run["id"])
        with patch.object(worker,"exchange",return_value={"refused":"호스트 미지원"}) as adapter:
            worker.deliver(self.s.path,job)
            adapter.assert_called_once()
        self.assertFalse(worker.pending(self.s))
        self.call("project.editModels",id=self.project,cell="B.worker",candidates=[models.ASTRA+"high"],expected_revision=1)
        args = dict(id=run["id"],job_id=job["id"],request_id="replace",choice=models.ASTRA+"high",reason="지원 조합 사용",
                    expected_revision=1,policy_revision=2)
        saved = self.call("run.replaceModel",**args)
        self.assertEqual(self.call("run.replaceModel",**args),saved)
        delivery = self.s.run(run["id"])["deliveries"][0]
        self.assertEqual(delivery["model_selection"],saved)
        self.assertEqual(delivery["previous_attempts"][0]["selection"],run["snapshot"]["model_selection"])
        frozen = json.loads(self.s.one("SELECT request FROM deliveries WHERE job_id=?",job["id"])["request"])
        self.assertNotEqual(frozen["message_id"],job["id"])
        self.assertEqual(frozen["selection"],saved)
        self.assertEqual(frozen["provider"], "codex/gpt-6.2-astra")
        self.assertEqual(frozen["provider"], self.s.run(run["id"])["provider"])

    def test_reuse_assignment_and_stale_policy(self):
        card = self.card()
        plan = self.plan(card)
        args = dict(task_id=card,request_id="secretary",expected_revision=1,secretary_url="paseo://h/test/agent/sec",
                    instruction="검토 승인 후 실행",choice=models.ASTRA+"high",reason="검토 범위",policy_revision=1)
        with patch.dict(os.environ,PASEO_AGENT_ID="sec"):
            with self.assertRaises(BoardError):
                self.call("run.assignPlan",**dict(args,policy_revision=5))
            self.call("run.assignPlan",**args)
            self.call("run.assignPlan",**args)
        messages=self.s.rows("SELECT * FROM model_messages")
        self.assertEqual(len(messages),1)
        self.assertEqual(json.loads(messages[0]["selection"])["selector"],args["secretary_url"])
        self.assertEqual(self.s.run(plan)["chat_url"],"paseo://h/test/agent/"+plan)

    def test_manual_reviewer_with_an_existing_po_has_no_review_turn(self):
        card = self.card()
        self.plan(card)
        run = self.call("run.start", task_id=card, mode="delegate", reviewer="human")
        self.call("run.submit",actor=run["id"], id=run["id"],result="OK",evidence="대조")
        self.assertEqual([job["kind"] for job in self.s.run(run["id"])["deliveries"]], ["launch"])
        self.assertNotIn("review_selection",run["snapshot"])

    def test_rejected_batch_child_uses_new_policy_but_its_old_run_stays_pinned(self):
        parent = self.card("A")
        child = self.card("D", parent_id=parent)
        batch = self.call("run.start", task_id=parent, mode="batch")
        first = self.s.active(child)
        self.call("project.editModels", id=self.project, cell="D.worker",
                  candidates=[models.SOL+"medium"], expected_revision=1)
        self.call("run.submit", actor=first["id"], id=first["id"],result="제출", evidence="근거")
        self.call("run.review", actor=batch["id"], id=first["id"], decision="reject", note="보완")
        second = self.s.active(child)
        self.assertNotEqual(second["id"],first["id"])
        self.assertEqual(second["snapshot"]["model_selection"]["selected"],models.SOL+"medium")
        self.assertEqual(self.s.run(first["id"])["snapshot"]["model_selection"]["selected"],models.DEFAULTS["D.worker"])

    def test_ungraded_delegation_and_manual_work(self):
        card = self.card("")
        with self.assertRaisesRegex(BoardError,"등급"):
            self.call("run.start",task_id=card,mode="delegate")
        manual = self.call("run.start",task_id=card,mode="manual")
        self.assertFalse(manual["deliveries"])
        self.assertNotIn("model_selection",manual["snapshot"])
