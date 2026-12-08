import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from board.api import invoke
from board.completion import CONFIRM, DIRECT, HOLD, PR, REVISE
from board.db import BoardError, Store


class CompletionTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name).resolve()
        self.s = Store(self.dir / "board.db")
        self.addCleanup(self.s.db.close)
        self.project = self.call("project.create", title="검증")["id"]

    def call(self, op, actor=None, **args):
        return invoke(self.s, op, args, actor=actor, wake=False)

    def task(self, title, **args):
        return self.call("task.create", project_id=self.project, title=title, grade="C", instruction="지시",
                         acceptance="조건", **args)["id"]

    def accept(self, task, mode="manual"):
        run = self.call("run.start", task_id=task, mode=mode)["id"]
        self.call("run.submit", actor=run if mode == "delegate" else None, id=run,
                  result="산출물", evidence="검증 3건, 미검증 1건", result_links=["proof.md"])
        self.call("run.review", id=run, decision="accept", note="조건별 검수")
        return run

    def test_siblings_can_use_results_but_external_successors_and_cleanup_wait(self):
        root = self.task("전체")
        a, b = (self.task(k, parent_id=root) for k in "AB")
        self.call("task.depend", id=b, after=[a])
        next_root = self.task("외부")
        self.call("task.depend", id=next_root, after=[root])
        external_child = self.task("외부 하위", parent_id=next_root)
        self.accept(a, "delegate")
        self.assertTrue(self.call("task.show", id=b)["can_start_manual"])
        self.assertFalse(self.call("task.show", id=a)["can_cleanup"])
        self.accept(b)
        aggregate = self.s.active(root)
        self.assertEqual(len(aggregate["links"]), 1)
        self.call("run.review", id=aggregate["id"], decision="accept", note="통합 검증")
        for action, args in [("run.start", {"task_id": root, "mode": "manual"}),
                             ("task.create", {"project_id": self.project, "parent_id": root, "title": "추가"}),
                             ("task.delete", {"id": a}), ("task.cleanup", {"id": a}),
                             ("task.cleanupPreview", {"id": root}),
                             ("run.start", {"task_id": external_child, "mode": "manual"})]:
            with self.subTest(action=action), self.assertRaises(BoardError):
                self.call(action, **args)
        d = self.call("run.requestCompletion", id=aggregate["id"], kind="result")
        self.assertIn("proof.md", d["impact"])
        self.assertIn("통합 검증", d["impact"])
        self.call("decision.answer", id=d["id"], choice=CONFIRM)
        self.assertTrue(self.call("task.show", id=a)["can_cleanup"])
        self.assertEqual(self.call("run.start", task_id=external_child, mode="manual")
                         ["snapshot"]["predecessors"][0]["id"], aggregate["id"])

    def test_hold_rework_and_stale_decisions(self):
        task = self.task("보고서", completion_kind="result")
        run = self.accept(task, "delegate")
        ask = {"id": run, "kind": "result"}
        first = self.call("run.requestCompletion", **ask)
        self.assertEqual(len(self.call("decision.list")), 1)
        with self.assertRaises(BoardError):
            self.call("decision.answer", id=first["id"], choice=CONFIRM, actor=run)
        with self.assertRaises(BoardError):
            self.call("decision.answer", id=first["id"], answer="확인해 볼게요")
        self.call("decision.answer", id=first["id"], choice=HOLD)
        self.assertEqual(self.call("run.requestCompletion", **ask)["id"], first["id"])
        resumed = self.call("decision.resume", id=first["id"])
        self.assertEqual(self.call("decision.resume", id=first["id"])["id"], resumed["id"])
        self.call("decision.answer", id=resumed["id"], choice=REVISE, reason="누락 근거 추가")
        self.assertEqual(self.s.task(task)["status"], "ready")
        self.call("task.edit", id=task, acceptance="바뀐 조건")
        newer = self.accept(task)
        new_question = self.call("run.requestCompletion", id=newer, kind="result")
        self.assertNotEqual(resumed["id"], new_question["id"])
        with self.assertRaises(BoardError):
            self.call("run.requestCompletion", **ask)
        self.call("decision.answer", id=new_question["id"], choice=CONFIRM)
        proof = self.call("task.show", id=task)["completion"]
        self.call("decision.answer", id=new_question["id"], choice=CONFIRM)
        self.assertEqual(self.call("task.show", id=task)["completion"], proof)
        self.assertEqual(self.s.run(run)["state"], "accepted")

    def test_rework_reopens_affected_siblings_only(self):
        root = self.task("취합")
        a, b, c = (self.task(k, parent_id=root) for k in "ABC")
        self.call("task.depend", id=b, after=[a])
        for child in (a, b, c):
            self.accept(child)
        run = self.s.active(root)["id"]
        self.call("run.review", id=run, decision="accept", note="통합")
        d = self.call("run.requestCompletion", id=run, kind="result")
        self.call("decision.answer", id=d["id"], choice=REVISE)
        self.call("run.reworkChildren", id=d["id"], child_ids=[a])
        self.assertEqual([self.s.task(k)["status"] for k in (a, b, c)], ["ready", "ready", "done"])
        self.assertFalse(self.call("task.show", id=b)["can_start_manual"])
        self.accept(a)
        self.accept(b)
        self.assertNotEqual(self.s.active(root)["id"], run)

    def target(self, repository, commit="a" * 40):
        return dict(repository=repository, source_branch="feature", commit=commit, branch="main")

    def test_real_git_target_and_all_destinations(self):
        def git(*args):
            return subprocess.check_output(["git", "-C", str(self.dir), *args], text=True,
                                           stderr=subprocess.DEVNULL).strip()
        git("init", "-b", "main")
        def commit(msg):
            git("-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-m", msg)
        commit("base")
        git("branch", "second")
        git("switch", "-c", "feature")
        commit("reviewed")
        head = git("rev-parse", "HEAD")
        target = self.target(str(self.dir), head)
        task = self.task("개발", completion_kind="development")
        run = self.accept(task)
        with self.assertRaises(BoardError):
            self.call("run.requestCompletion", id=run, kind="result")
        d = self.call("run.requestCompletion", id=run, kind="development",
                      targets=[target, dict(target, repository=self.dir.as_uri(), branch="second")])
        self.call("decision.answer", id=d["id"], choice=DIRECT)
        def verify():
            return self.call("run.verifyCompletion", id=d["id"])
        self.assertTrue(verify()["error"])
        git("branch", "-f", "main", head)
        partial = verify()
        self.assertTrue(partial["error"])
        self.assertEqual(partial["proof"][0]["target_commit"], head)
        self.assertEqual(self.s.task(task)["status"], "awaiting")
        git("branch", "-f", "second", head)
        proof = verify()
        self.assertTrue(proof["completed_at"])
        self.assertEqual(len(proof["proof"]), 2)
        git("branch", "-D", "second")
        self.assertEqual(verify(), proof)

    def test_pr_requires_merged_reviewed_head_correct_base_and_reachable_result(self):
        repo = "https://github.com/team/repo"
        task = self.task("PR 검증")
        run = self.accept(task)
        target = self.target(repo)
        d = self.call("run.requestCompletion", id=run, kind="development", targets=[target])
        self.call("decision.answer", id=d["id"], choice=PR)
        merged, tip = "b" * 40, "c" * 40
        pr = dict(state="closed", merged=True, merged_at="now", merge_commit_sha=merged,
                  base={"repo": {"full_name": "team/repo"}, "ref": "main"}, head={"sha": target["commit"], "ref": "feature"})
        ref = {"ref": "refs/heads/main", "object": {"type": "commit", "sha": tip}}
        compare = {"status": "ahead", "merge_base_commit": {"sha": merged}}
        url = repo + "/pull/7"
        def check(*responses, urls=None):
            with patch("board.integration.github", side_effect=responses):
                return self.call("run.verifyCompletion", id=d["id"], **({"pr_urls": urls} if urls else {}))
        wrong_url = check(urls=["https://github.com/other/repo/pull/7"])
        self.assertTrue(wrong_url["error"])
        for responses in ([dict(pr, state="open", merged=False)], [dict(pr, merged=False)],
                          [dict(pr, base=dict(pr["base"], ref="other"))], [dict(pr, head=dict(pr["head"], sha=tip))],
                          [pr, ref, dict(compare, status="diverged")], [BoardError("권한 오류")]):
            with self.subTest(responses=responses):
                self.assertTrue(check(*responses, urls=[url])["error"])
                self.assertEqual(self.s.task(task)["status"], "awaiting")
        result = check(pr, ref, compare)
        self.assertEqual(result["proof"][0]["merge_commit"], merged)
        self.assertEqual(result["proof"][0]["pr_url"], url)
        self.assertEqual(self.s.task(task)["status"], "done")

    def test_target_change_invalidates_old_answer_and_reuses_matching_prior_decision(self):
        target = self.target("https://github.com/team/repo")
        task = self.task("결정 재사용")
        run = self.accept(task)
        po = "paseo://h/host/agent/po"
        earlier = self.call("decision.register", task_id=task, run_id=run, request_id="explicit",
                            po_chat_url=po, question="이 검수 결과를 어떻게 반영할까요?",
                            options=[DIRECT, PR, REVISE, HOLD], recommendation="PR 검토",
                            impact=f"{target['repository']} · feature @ {target['commit']} → main")
        self.call("decision.answer", id=earlier["id"], choice=PR)
        args = dict(id=run, kind="development", targets=[target], po_chat_url=po)
        self.assertEqual(self.call("run.requestCompletion", **args)["id"], earlier["id"])
        changed = dict(args, targets=[dict(target, branch="release")])
        with self.assertRaises(BoardError):
            self.call("run.requestCompletion", **changed)
        replacement = self.call("run.requestCompletion", replaces=earlier["id"], **changed)
        self.assertIsNone(replacement["answer"])
        with self.assertRaises(BoardError):
            self.call("run.verifyCompletion", id=earlier["id"], pr_urls=["url"])
        self.assertEqual(len(self.call("decision.list")), 2)

    def test_decision_changed_during_ref_lookup_cannot_complete(self):
        task = self.task("동시 확인")
        run = self.accept(task)
        target = self.target("https://github.com/team/repo")
        args = dict(id=run, kind="development", targets=[target])
        first = self.call("run.requestCompletion", **args)
        self.call("decision.answer", id=first["id"], choice=DIRECT)

        def replace_while_reading(*_):
            with Store(self.s.path) as other:
                invoke(other, "run.requestCompletion", dict(args, replaces=first["id"],
                       targets=[dict(target, branch="release")]), wake=False)
            return dict(target, target_commit=target["commit"])

        with patch("board.integration.verify", side_effect=replace_while_reading), self.assertRaises(BoardError):
            self.call("run.verifyCompletion", id=first["id"])
        current = self.call("task.show", id=task)
        self.assertEqual(current["status"], "awaiting")
        self.assertIsNone(current["completion"]["proof"])
        self.assertNotEqual(current["completion"]["decision_id"], first["id"])

    def test_manual_parent_can_submit_revised_integration_and_preserves_user_reason(self):
        task = self.task("통합 재검수", completion_kind="result")
        child = self.task("그대로 인수", parent_id=task)
        self.accept(child)
        run = self.s.active(task)["id"]
        self.call("run.review", id=run, decision="accept", note="초기 검수")
        d = self.call("run.requestCompletion", id=run, kind="result")
        self.call("decision.answer", id=d["id"], choice=REVISE, reason="통합 시험 2건을 추가")
        revised = self.call("run.start", task_id=task, mode="manual")
        self.assertEqual(revised["snapshot"]["user_revision"]["reason"], "통합 시험 2건을 추가")
        self.assertEqual(revised["state"], "working")
        self.call("run.submit", id=revised["id"], result="보완", evidence="통합 시험 2건 통과")
        self.call("run.review", id=revised["id"], decision="accept", note="새 근거 대조")
        next_question = self.call("task.show", id=task)["completion"]["decision"]
        self.assertNotEqual(next_question["id"], d["id"])
        self.assertIn("통합 시험 2건 통과", next_question["impact"])
        self.assertIsNone(next_question["answer"])

    def test_bound_worker_and_batch_cannot_apply_user_decision_or_verify_target(self):
        root = self.task("개발", completion_kind="development")
        plan = self.call("run.start", task_id=root, mode="plan")["id"]
        po = "paseo://h/host/agent/po"
        self.s.db.execute("UPDATE runs SET chat_url=? WHERE id=?", (po, plan))
        child = self.task("하위", parent_id=root)
        batch = self.call("run.start", task_id=root, mode="batch")["id"]
        worker = self.s.active(child)["id"]
        self.call("run.submit", actor=worker, id=worker, result="하위", evidence="검증")
        self.call("run.review", actor=batch, id=worker, decision="accept", note="하위 인수")
        target = self.target("https://github.com/team/repo")
        self.call("run.review", actor=plan, id=batch, decision="accept", note="통합", kind="development", targets=[target])
        decision = self.call("task.show", id=root)["completion"]["decision"]
        for actor in (batch, worker, plan):
            with self.assertRaises(BoardError):
                self.call("decision.answer", actor=actor, id=decision["id"], choice=DIRECT)
        self.call("decision.answer", id=decision["id"], choice=DIRECT)
        for actor in (batch, worker):
            with self.assertRaises(BoardError):
                self.call("run.verifyCompletion", actor=actor, id=decision["id"])
        with patch("board.integration.verify", return_value=dict(target, target_commit=target["commit"])):
            verified = self.call("run.verifyCompletion", actor=plan, id=decision["id"])
        self.assertTrue(verified["completed_at"])

    def test_v4_completed_history_is_not_rewritten(self):
        task = self.task("기존 완료")
        run = self.accept(task)
        self.s.db.execute("DROP TABLE completion_reviews")
        self.s.db.execute("PRAGMA user_version=4")
        self.s.status(task, "done")
        history = self.s.history(task)
        with Store(self.s.path) as migrated:
            card = invoke(migrated, "task.show", {"id": task}, wake=False)
            self.assertTrue(card["can_cleanup"])
            self.assertEqual(card["runs"], history)
            self.assertIsNone(card["completion"])
            self.assertEqual(card["runs"][0]["id"], run)
            self.assertEqual(card["runs"][0]["links"], ["proof.md"])
