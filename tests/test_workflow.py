import concurrent.futures
import json
import os
import subprocess
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from board import worker
from board.api import invoke
from board.db import BoardError, Store


class WorkflowTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name).resolve() / "fixture.db"
        self.store = Store(self.path)
        self.addCleanup(self.store.db.close)
        self.pid = self.call("project.create", title="문서 작업")["id"]

    def call(self, name, actor=None, **args):
        return invoke(self.store, name, args, actor=actor, wake=False)

    def task(self, title, parent=None):
        args = {"project_id": self.pid, "title": title, "grade": "C", "instruction": title + " 수행", "acceptance": title + " 확인"}
        if parent:
            args["parent_id"] = parent
        return self.call("task.create", **args)["id"]

    def start(self, task, mode, **args):
        return self.call("run.start", task_id=task, mode=mode, **args)

    def submit(self, run, **fields):
        args = {"id": run["id"], "result": "산출물", "evidence": "실측 7건 일치", "result_links": ["proof.md"], **fields}
        return self.call("run.submit", actor=run["id"] if run["mode"] == "delegate" else None, **args)

    def verify(self, run, decision="accept", note="자료를 직접 확인"):
        return self.call("run.review", actor=run["batch_id"], id=run["id"], decision=decision, note=note)

    def confirm(self, run):
        decision = self.call("run.requestCompletion", id=run["id"], kind="result")
        self.call("decision.answer", id=decision["id"], choice="결과 확인·완료")

    @patch("board.worker.exchange")
    def test_cleanup_only_archives_completed_cards_own_sessions(self, exchange):
        card = self.task("완료 카드")
        plan = self.start(card, "plan")
        other = self.start(self.task("다른 카드"), "plan")
        with self.assertRaises(BoardError):
            self.call("task.cleanup", id=card)
        manual = self.start(card, "manual")
        self.submit(manual)
        self.verify(manual)
        self.confirm(manual)
        with self.assertRaises(BoardError):
            self.call("task.cleanup", id=card)
        self.store.db.execute("UPDATE jobs SET phase='done' WHERE target_id=?", (plan["id"],))
        self.store.db.execute("UPDATE runs SET agent_id=id,chat_url='paseo://test' WHERE id=?", (plan["id"],))
        with self.assertRaises(BoardError):
            self.call("task.cleanup", actor=other["id"], id=card)
        exchange.assert_not_called()
        exchange.return_value = {"archived_at": "today"}
        self.assertEqual(self.call("task.cleanup", id=card), {"archived_sessions": 1, "removed_worktrees": []})
        exchange.assert_called_once_with("paseo", {"op": "archive", "agent_id": plan["id"],
                                                   "run_id": plan["id"], "chat_url": "paseo://test",
                                                   "executor_home": plan["snapshot"]["executor_home"]})

    def test_cleanup_candidates_and_selected_removal(self):
        repo = self.path.parent / "repo"
        def git(*args):
            subprocess.run(["git", "-C", str(repo), *map(str, args)], check=True, capture_output=True)
        repo.mkdir()
        git("init")
        git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "base")
        first, second = [self.path.parent / name for name in ("first", "second")]
        for tree in (first, second):
            git("worktree", "add", "-b", tree.name, tree)
        card = self.task("정리할 카드")
        run = self.start(card, "manual")
        self.submit(run, result_links=[str(first / "missing"), second.as_uri(), str(repo), "https://example.org"])
        self.verify(run)
        # Exercise the manual path for cards completed before automatic cleanup.
        with patch("board.auto_cleanup.enqueue"):
            self.confirm(run)
        other = self.task("공유 카드")
        self.submit(self.start(other, "manual"), result_links=[str(first / "proof")])
        preview = self.call("task.cleanupPreview", id=card)
        self.assertEqual(preview, [{"path": str(first), "shared": [{"id": other, "title": "공유 카드"}]},
                                   {"path": str(second), "shared": []}])
        self.call("task.cleanup", id=card)
        with self.assertRaises(BoardError):
            self.call("task.cleanup", id=card, worktrees=[str(repo)])
        local = first / "untracked.txt"
        local.touch()
        with self.assertRaises(BoardError):
            self.call("task.cleanup", id=card, worktrees=[str(second), str(first)])
        self.assertTrue(local.exists() and second.exists())
        local.unlink()
        self.call("task.cleanup", id=card, worktrees=[str(first)])
        self.assertFalse(first.exists())
        self.assertTrue(second.exists())
        git("show-ref", "--verify", "refs/heads/first")
        self.assertEqual(self.call("task.cleanupPreview", id=card), preview[1:])

    def test_existing_project_databases_keep_their_paths(self):
        import sqlite3
        for version in (1, 2):
            with self.subTest(version=version):
                path = self.path.with_name(f"v{version}.db")
                with sqlite3.connect(path) as db:
                    db.execute("CREATE TABLE projects(id TEXT PRIMARY KEY,title TEXT,cwd TEXT,created_at TEXT)")
                    db.execute("INSERT INTO projects VALUES('p','기존','/existing','created')")
                    if version == 2:
                        db.execute("ALTER TABLE projects ADD COLUMN archived_at TEXT")
                        db.execute("UPDATE projects SET archived_at='archived'")
                    db.execute(f"PRAGMA user_version={version}")
                with Store(path) as migrated:
                    project = migrated.project("p")
                    self.assertEqual(project["cwd"], "/existing")
                    self.assertEqual(project["work_paths"], [])
                    self.assertEqual(project["archived_at"], "archived" if version == 2 else None)

    def test_work_paths_are_pinned_and_edits_are_atomic(self):
        root = self.path.parent
        paths = [str(root / name) for name in ("server", "site")]
        for path in paths:
            Path(path).mkdir()
        project = self.call("project.edit", id=self.pid, cwd=str(root), work_paths=paths + paths)
        self.assertEqual(project["work_paths"], paths)
        run = self.start(self.task("양쪽 수정"), "delegate")
        with self.assertRaises(BoardError):
            self.call("project.edit", id=self.pid, title="실패", work_paths=["missing"])
        self.assertEqual(self.call("project.show", id=self.pid), project)
        self.call("project.edit", id=self.pid, work_paths=[])
        job = self.store.one("SELECT * FROM jobs WHERE run_id=?", run["id"])
        request = worker.request_for(self.store, job)
        self.assertEqual(request["work_paths"], paths)
        self.assertEqual(request["cwd"], str(root))
        for path in paths:
            self.assertIn(path, request["prompt"])
        self.assertEqual(self.call("project.list")[0]["work_paths"], [])

    def test_delete_subtree_checks_revision_and_releases_surviving_dependencies(self):
        parent = self.task("삭제할 묶음")
        child = self.task("하위", parent)
        survivor = self.task("후속")
        self.call("task.depend", id=survivor, after=[parent])
        self.call("task.edit", id=parent, title="최신 제목")
        run = self.start(child, "manual", request_id="subtask")
        self.submit(run)
        self.verify(run)
        self.assertEqual(self.store.task(parent)["status"], "review")
        with self.assertRaises(BoardError) as stale:
            self.call("task.delete", id=parent, expected_revision=1)
        self.assertEqual(stale.exception.code, "stale_revision")
        self.assertEqual(self.store.task(survivor)["after"], [parent])
        self.assertEqual(self.call("task.delete", id=parent, expected_revision=2),
                         {"id": parent, "deleted_cards": 2})
        self.assertEqual([t["id"] for t in self.store.tasks(self.pid)], [survivor])
        self.assertEqual(self.store.task(survivor)["after"], [])
        self.assertEqual(self.store.task(survivor)["revision"], 3)
        self.assertIsNone(self.store.one("SELECT 1 FROM requests WHERE key='subtask'"))
        self.assertFalse(self.store.rows("PRAGMA foreign_key_check"))

    @patch.dict(os.environ, {"WORKBOARD_EXECUTOR": "paseo"})
    def test_batch_children_wait_for_coordinator_and_reuse_it_after_rejection(self):
        root = self.task("묶음")
        child = self.task("작업", root)
        batch = self.start(root, "batch")
        launch, = worker.due_jobs(self.store)
        self.assertEqual(worker.request_for(self.store, launch)["workspace_title"], "묶음")
        with self.store.transaction():
            worker.apply_reply(self.store, launch, {"agent_id": batch["id"], "chat_url": "chat"})
            self.store.db.execute("UPDATE jobs SET phase='done' WHERE id=?", (launch["id"],))
        first, = worker.due_jobs(self.store)
        self.assertEqual(worker.request_for(self.store, first)["batch_id"], batch["id"])
        run = self.store.active(child)
        self.submit(run)
        self.verify(run, "reject", "보완")
        retry = self.store.active(child)
        self.assertNotEqual(retry["id"], run["id"])
        job = self.store.one("SELECT * FROM jobs WHERE run_id=?", retry["id"])
        self.assertEqual(worker.request_for(self.store, job)["batch_id"], batch["id"])

    def test_delete_in_batch_preserves_sibling_and_does_not_launch_blocked_successor(self):
        parent = self.task("상위")
        a, b, c = (self.task(title, parent) for title in ("A", "B", "C"))
        self.call("task.depend", id=b, after=[a])
        batch = self.start(parent, "batch")
        a_run = self.store.active(a)
        a_job = self.store.one("SELECT * FROM jobs WHERE run_id=?", a_run["id"])
        c_run = self.store.active(c)
        self.call("task.delete", id=a)
        with patch.object(worker, "exchange") as exchange:
            worker.deliver(self.path, a_job)
            exchange.assert_not_called()
        historic = self.store.run(batch["id"])
        self.assertEqual(historic["state"], "scope_changed")
        self.assertEqual(historic["snapshot"], batch["snapshot"])
        self.assertIsNone(self.store.active(parent))
        self.assertEqual(self.store.active(c)["id"], c_run["id"])
        self.assertFalse(self.store.history(b))
        self.assertEqual(self.store.task(b)["after"], [])
        self.submit(c_run)
        self.verify(c_run)
        self.assertFalse(self.store.history(b))
        next_batch = self.start(parent, "batch")
        self.assertEqual(self.store.active(b)["batch_id"], next_batch["id"])
        self.assertEqual(self.store.history(c)[0]["batch_id"], batch["id"])
        self.assertEqual(self.call("project.delete", id=self.pid)["deleted_cards"], 3)
        self.assertFalse(self.store.rows("PRAGMA foreign_key_check"))

    def test_delete_last_child_and_rebuild_parent_review(self):
        parent = self.task("묶음")
        a, b = self.task("남는 결과", parent), self.task("삭제할 결과", parent)
        for child in (a, b):
            run = self.start(child, "manual")
            self.submit(run)
            self.verify(run)
        initial = self.store.active(parent)
        self.call("task.delete", id=b)
        revised = self.store.active(parent)
        self.assertEqual(self.store.run(initial["id"])["state"], "scope_changed")
        self.assertNotEqual(revised["id"], initial["id"])
        self.assertEqual(revised["state"], "review")
        self.assertNotIn("삭제할 결과", revised["result"])
        self.assertIn("남는 결과", revised["result"])
        self.call("task.delete", id=a)
        self.assertIsNone(self.store.active(parent))
        self.assertEqual(self.store.task(parent)["status"], "todo")
        self.assertEqual(self.start(parent, "manual")["task_id"], parent)

    def test_redelegation_after_deletion_validates_rejected_sibling_again(self):
        parent = self.task("처리할 묶음")
        removed, retained = (self.task(title, parent) for title in ("정리", "수정"))
        self.start(parent, "batch")
        run = self.store.active(retained)
        self.call("task.delete", id=removed)
        self.submit(run)
        self.verify(run, "reject", "근거를 보완")
        self.call("task.edit", id=retained, instruction="")
        with self.assertRaisesRegex(BoardError, "지시와 인수조건"):
            self.start(parent, "batch")
        self.assertIsNone(self.store.active(parent))
        self.call("task.edit", id=retained, instruction="보완한 근거 제출")
        next_batch = self.start(parent, "batch")
        replacement = self.store.active(retained)
        self.assertEqual(replacement["batch_id"], next_batch["id"])
        self.assertEqual(replacement["snapshot"]["rework"]["review_note"], "근거를 보완")

    def test_project_deletion_discards_delayed_receipt_and_preserves_linked_file(self):
        marker = self.path.parent / "자료.txt"
        marker.write_text("파일 원본")
        self.call("project.edit", id=self.pid, cwd=str(self.path.parent))
        other = self.call("project.create", title="보존할 프로젝트")
        held = self.call("task.create", project_id=other["id"], title="유지")
        task = self.task("실행 중")
        self.call("task.edit", id=task, links=[str(marker)])
        with patch.dict(os.environ, {"WORKBOARD_EXECUTOR": "/fixture"}):
            run = self.start(task, "delegate", request_id="delete-race")
        job, = worker.due_jobs(self.store)
        for op in ("task.delete", "project.delete"):
            with self.assertRaises(BoardError) as refused:
                self.call(op, actor=run["id"], id=task if op == "task.delete" else self.pid)
            self.assertEqual(refused.exception.code, "forbidden")

        def delete_during_delivery(executor, request):
            self.assertEqual(request["run_id"], run["id"])
            self.assertIsNotNone(self.store.one("SELECT 1 FROM deliveries WHERE job_id=?", job["id"]))
            self.assertEqual(self.call("project.delete", id=self.pid), {"id": self.pid, "deleted_cards": 1})
            return {"run_id": run["id"], "agent_id": run["id"], "chat_url": "fixture://delayed"}

        with patch.object(worker, "exchange", side_effect=delete_during_delivery) as exchange:
            worker.deliver(self.path, job)
            worker.deliver(self.path, job)
            self.assertEqual(exchange.call_count, 1)
        self.assertEqual(marker.read_text(), "파일 원본")
        self.assertEqual(self.call("project.list"), [other])
        self.assertEqual(self.store.tasks(other["id"]), [held])
        for table in ("deliveries", "jobs", "requests", "runs", "dependencies"):
            self.assertFalse(self.store.rows(f"SELECT * FROM {table}"))
        self.assertFalse(self.store.rows("PRAGMA foreign_key_check"))

    def test_archive_pauses_waiting_deliveries_and_restores_same_run(self):
        task = self.task("대기 중")
        run = self.start(task, "delegate")
        job, = worker.due_jobs(self.store)
        archived = self.call("project.archive", id=self.pid)
        self.assertEqual(self.call("project.list"), [])
        self.assertEqual(self.call("project.list", status="archived"), [archived])
        self.assertFalse(worker.pending(self.store))
        self.assertEqual(worker.due_jobs(self.store), [])
        with patch.object(worker, "exchange") as exchange:
            worker.deliver(self.path, job)
            exchange.assert_not_called()
        with self.assertRaisesRegex(BoardError, "복원"):
            self.start(task, "manual")
        self.call("project.restore", id=self.pid)
        self.assertEqual(worker.due_jobs(self.store), [job])
        self.assertEqual(self.store.run(run["id"]), run)

    def test_archive_during_send_still_collects_result(self):
        with patch.dict(os.environ, WORKBOARD_EXECUTOR="/fixture"):
            run = self.start(self.task("진행 중"), "delegate")
        job, = worker.due_jobs(self.store)

        def archive_during_send(executor, request):
            self.call("project.archive", id=self.pid)
            return {"chat_url": "fixture://sent", "agent_id": run["id"]}

        with patch.object(worker, "exchange", side_effect=archive_during_send):
            worker.deliver(self.path, job)
        self.store.db.execute("UPDATE jobs SET next_at=0")
        observe, = worker.due_jobs(self.store)
        self.assertEqual(observe["phase"], "observe")
        output = {"run_id": run["id"], "result": "산출물", "evidence": "확인"}
        with patch.object(worker, "exchange", return_value={"status": "idle", "output": output}):
            worker.deliver(self.path, observe)
        self.assertEqual(self.store.run(run["id"])["result"], "산출물")
        self.assertFalse(worker.pending(self.store))

    def deliver_with(self, reply, phase):
        job, = [j for j in worker.due_jobs(self.store) if j["phase"] == phase]
        with patch.object(worker, "exchange", return_value=reply) as exchange:
            worker.deliver(self.path, job)
        self.store.db.execute("UPDATE jobs SET next_at=0")
        return exchange.call_args[0][1] if exchange.call_args else None

    def test_invalid_final_asks_worker_twice_then_po_and_keeps_collecting(self):
        card = self.task("형식 확인")
        plan = self.start(card, "plan")
        self.store.db.execute("UPDATE runs SET agent_id='po',chat_url='paseo://h/x/agent/po' WHERE id=?", (plan["id"],))
        with patch.dict(os.environ, WORKBOARD_EXECUTOR="/fixture"):
            run = self.start(card, "delegate")
        self.store.db.execute("UPDATE jobs SET phase='done' WHERE target_id=?", (plan["id"],))
        self.deliver_with({"chat_url": "paseo://h/x/agent/w", "agent_id": "w"}, "send")
        invalid = lambda digest: {"status": "idle", "output": None, "output_problem": "evidence는 문자열이어야 합니다.",
                                  "output_digest": digest}
        sent = {"delivered": True}
        for digest in ("d1", "d2"):
            self.deliver_with(invalid(digest), "observe")
            request = self.deliver_with(sent, "correct")
            self.assertEqual((request["op"], request["agent_id"]), ("remind", "w"))
            self.assertIn("evidence는 문자열이어야", request["prompt"])
            self.assertIn("run_submit은 호출하지 마세요", request["prompt"])
        # The same final is not reminded again.
        self.deliver_with(invalid("d2"), "observe")
        job, = worker.due_jobs(self.store)
        self.assertEqual(job["phase"], "observe")
        self.assertIn("형식", job["error"])
        self.deliver_with(invalid("d3"), "observe")
        request = self.deliver_with(sent, "escalate")
        self.assertEqual((request["agent_id"], request["chat_url"]), ("po", "paseo://h/x/agent/po"))
        self.assertIn("paseo://h/x/agent/w", request["prompt"])
        self.deliver_with(invalid("d4"), "observe")
        self.assertEqual(worker.due_jobs(self.store)[0]["phase"], "observe")
        output = {"run_id": run["id"], "result": "산출물", "evidence": "확인", "links": []}
        self.deliver_with({"status": "idle", "output": output}, "observe")
        self.assertEqual(self.store.run(run["id"])["state"], "review")

    def test_turns_behind_a_refused_turn_do_not_keep_the_worker_running(self):
        from board import models
        plan = self.start(self.task("막힌 대화"), "plan")
        self.store.db.execute("UPDATE runs SET agent_id='po',chat_url='paseo://h/x/agent/po' WHERE id=?", (plan["id"],))
        self.store.db.execute("UPDATE jobs SET phase='done'")
        refused = models.queue_turn(self.store, plan, plan, "select:a", {"selected": "x"}, "선택")
        models.queue_turn(self.store, plan, plan, "individualReview", {"selected": "x"}, "검수")
        self.assertTrue(worker.pending(self.store))
        self.store.db.execute("UPDATE jobs SET phase='blocked' WHERE id=?", (refused,))
        self.assertEqual(worker.due_jobs(self.store), [])
        self.assertFalse(worker.pending(self.store))
        # run replaceModel resends the refused turn, so the queue moves again.
        self.store.db.execute("UPDATE jobs SET phase='send' WHERE id=?", (refused,))
        self.assertTrue(worker.pending(self.store))

    def test_po_accepts_result_for_changed_card_only_when_naming_the_reviewed_revision(self):
        from board import completion
        card = self.task("판본 변경")
        plan = self.start(card, "plan")
        self.store.db.execute("UPDATE runs SET agent_id='po',chat_url='paseo://h/x/agent/po' WHERE id=?", (plan["id"],))
        run = self.start(card, "delegate")
        started = run["snapshot"]["task"]["revision"]
        changed = self.call("task.edit", id=card, expected_revision=started, spec="작업 중 추가 범위")["revision"]
        self.submit(run)
        review = dict(actor=plan["id"], id=run["id"], decision="accept", note="현재 판본 기준 대조")
        with self.assertRaisesRegex(BoardError, f"reviewed_revision={changed}"):
            self.call("run.review", **review)
        with self.assertRaisesRegex(BoardError, "카드가 변경됐습니다"):
            self.call("run.review", **review, reviewed_revision=started)
        accepted = self.call("run.review", **review, reviewed_revision=changed)
        self.assertEqual(accepted["state"], "accepted")
        self.assertEqual(self.store.task(card)["status"], "awaiting")
        decision = self.call("run.requestCompletion", actor=plan["id"], id=run["id"], kind="result")
        self.assertEqual(decision["context"]["task_revision"], changed)
        self.assertEqual(completion.reviewed_revision(self.store, run), changed)
        from board import mcp
        self.assertEqual(mcp.integers({"reviewed_revision": "5", "note": "5", "expected_revision": "05"}),
                         {"reviewed_revision": 5, "note": "5", "expected_revision": "05"})

    def test_standalone_po_dispatches_only_after_start_approval(self):
        card = self.task("단독 기획")
        plan = self.start(card, "plan")
        url = "paseo://h/x/agent/po"
        self.store.db.execute("UPDATE runs SET agent_id='po',chat_url=? WHERE id=?", (url, plan["id"]))
        dispatch = dict(actor=plan["id"], task_id=card, mode="delegate")

        def review(revision, answer):
            decision = self.call("decision.register", request_id=f"planning-review:{card}:r{revision}", task_id=card,
                                 run_id=plan["id"], question="착수할까요?", impact="영향",
                                 options=["착수 승인", "수정 요청", "보류"], recommendation="착수", po_chat_url=url)
            self.call("decision.answer", id=decision["id"], choice=answer)

        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("run.start", **dispatch)
        review(1, "보류")
        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("run.start", **dispatch)
        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("run.start", **dict(dispatch, mode="manual"))
        review(2, "착수 승인")
        self.assertEqual(self.call("run.start", **dispatch)["mode"], "delegate")

    def test_no_paseo_manual_title_only_and_rework(self):
        self.assertIsNone(self.store.project(self.pid)["cwd"])
        card = self.call("task.create", project_id=self.pid, title="메모")
        with self.assertRaisesRegex(BoardError, "지시와 인수조건"):
            self.start(card["id"], "manual")
        self.call("task.edit", id=card["id"], expected_revision=1, instruction="기록", acceptance="한 문단")
        with self.assertRaisesRegex(BoardError, "다시 저장"):
            self.call("task.edit", id=card["id"], expected_revision=1, title="오래된 내용")
        self.call("task.ready", id=card["id"])
        self.assertFalse(self.store.history(card["id"]))
        run = self.start(card["id"], "manual", request_id="initial")
        self.submit(run)
        self.verify(run, "reject", "출처 누락")
        self.call("task.edit", id=card["id"], spec="출처 링크 포함")
        revised = self.start(card["id"], "manual", request_id="rework")
        self.assertNotEqual(run["id"], revised["id"])
        self.assertEqual(revised["snapshot"]["rework"]["review_note"], "출처 누락")
        self.assertEqual(run["snapshot"]["task"]["spec"], "")
        self.assertEqual(revised["snapshot"]["task"]["revision"], 3)
        self.assertEqual(self.start(card["id"], "manual", request_id="initial")["id"], run["id"])
        self.submit(revised)
        self.verify(revised)
        self.assertEqual(self.store.task(card["id"])["status"], "awaiting")
        self.confirm(revised)
        self.assertEqual(self.store.task(card["id"])["status"], "done")
        self.assertFalse(worker.pending(self.store))

    def test_grade_on_legacy_cards_uses_planning_scope_and_revisions(self):
        root = self.task("카드의 API 경계를 결정")
        stored = json.loads(self.store.one("SELECT body FROM tasks WHERE id=?", root)["body"])
        del stored["grade"]
        self.store.db.execute("UPDATE tasks SET body=? WHERE id=?", (json.dumps(stored), root))
        self.assertEqual(self.call("task.show", id=root)["grade"], "")
        self.assertEqual(self.call("task.edit", id=root, why="합의한 목적")["grade"], "")

        plan = self.start(root, "plan")
        grade = self.call("task.edit", actor=plan["id"], id=root, expected_revision=2, grade="A")
        self.assertEqual((grade["grade"], grade["revision"]), ("A", 3))
        with self.assertRaises(BoardError) as stale:
            self.call("task.edit", actor=plan["id"], id=root, expected_revision=2, grade="B")
        self.assertEqual(stale.exception.code, "stale_revision")
        with self.assertRaises(BoardError) as invalid:
            self.call("task.edit", id=root, expected_revision=3, grade="E")
        self.assertEqual(invalid.exception.code, "invalid")
        other = self.task("별도 카드")
        with self.assertRaises(BoardError) as forbidden:
            self.call("task.edit", actor=plan["id"], id=other, grade="D")
        self.assertEqual(forbidden.exception.code, "forbidden")
        self.assertEqual(self.call("task.show", actor=plan["id"], id=root)["revision"], 3)

        run = self.start(root, "manual")
        self.assertEqual(run["snapshot"]["task"]["grade"], "A")
        self.assertEqual(self.call("task.edit", id=root, expected_revision=3, grade="")["grade"], "")
        self.submit(run)
        with self.assertRaises(BoardError) as stale:
            self.verify(run)
        self.assertEqual(stale.exception.code, "stale_revision")
        self.verify(run, "reject", "변경된 판본 재검수")
        replacement = self.start(root, "manual")
        self.submit(replacement)
        self.verify(replacement)
        with self.assertRaises(BoardError):
            self.call("task.edit", id=root, expected_revision=4, grade="C")
        self.assertEqual(self.call("run.show", id=run["id"])["snapshot"]["task"]["grade"], "A")

    def test_planning_instructions_only_reach_the_planner(self):
        card = self.task("검토할 초안")
        plan = self.start(card, "plan")
        job = self.store.one("SELECT * FROM jobs WHERE run_id=?", plan["id"])
        request = worker.request_for(self.store, job)
        self.assertTrue(request["use_mcp"])
        prompt = request["prompt"].split(worker.FOLDER_INSTRUCTION)[0]
        for requirement in (
            "역할: 기획", "planning/role.md", "planning/persistence.md", "planning/files.md",
            "planning/brief.md", "decisions.md", "session.md", "근거·범위·인수조건·미결정",
            "expected_revision", "grade", "task_show", "decision_register", "run_show",
            "[기획 검토]", "착수 승인·수정 요청·보류", "context.task_revision",
            "수정 중에는 등록을 유예", "착수 승인 전에는 실행을 시작하지 마세요", "run_start(delegate 또는 batch)",
        ):
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, prompt)

        delegated = self.start(self.task("작업"), "delegate")
        for message in (worker.launch_prompt(delegated), worker.review_prompt(delegated)):
            instructions = message.split(worker.FOLDER_INSTRUCTION)[0]
            self.assertNotIn("역할: 기획", instructions)
            self.assertNotIn("references/planning/", instructions)
        self.assertIn("워크보드 작업자", worker.launch_prompt(delegated))
        self.assertIn("일괄 검증", worker.review_prompt(delegated))

    def test_plan_scope_and_frozen_project_and_parent_revisions(self):
        root = self.task("기획")
        plan = self.start(root, "plan")
        self.assertNotEqual(plan["snapshot"]["cwd"], str(Path.cwd()))
        self.assertEqual(plan["snapshot"]["cwd"], str(self.path.parent / "fixture.db.workspaces" / self.pid))
        self.call("task.edit", actor=plan["id"], id=root, spec="합의한 범위", decisions="대상과 이유")
        child = self.call("task.create", actor=plan["id"], title="하위", parent_id=root, project_id=self.pid,
                          grade="C", instruction="검사", acceptance="확인")["id"]
        self.assertEqual(self.start(root, "plan")["id"], plan["id"])
        self.assertEqual(len(self.store.history(root)), 1)
        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("run.start", actor=plan["id"], task_id=child, mode="manual")
        other = self.task("다른 카드")
        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("task.edit", actor=plan["id"], id=other, spec="변경")
        self.call("project.edit", id=self.pid, cwd=str(self.path.parent))
        run = self.start(child, "delegate")
        self.call("task.edit", id=root, spec="다음 범위")
        self.assertEqual(run["snapshot"]["parent"]["spec"], "합의한 범위")
        self.assertEqual(run["snapshot"]["parent"]["revision"], 2)
        self.assertEqual(run["snapshot"]["cwd"], str(self.path.parent))
        with self.assertRaisesRegex(BoardError, "배정받은 담당자"):
            self.call("run.submit", id=run["id"], result="사칭", evidence="근거")

    def test_mixed_batch_rejection_frozen_instructions_and_final_ownership(self):
        root = self.task("상위")
        a,b,c,h,reserved = [self.task(k, root) for k in ("A","B","C","H","대기 중 사람")]
        self.call("task.depend", id=b, after=[a])
        self.call("task.depend", id=reserved, after=[a])
        self.call("task.assign", id=reserved, owner="human")
        human = self.start(h, "manual")
        batch = self.start(root, "batch")
        arun, crun = self.store.active(a), self.store.active(c)
        self.assertTrue(arun and crun)
        self.assertIsNone(self.store.active(b))
        self.assertEqual(self.store.active(h)["id"], human["id"])
        self.assertIsNone(self.store.active(reserved))
        with self.assertRaisesRegex(BoardError, "선행"):
            self.start(reserved, "manual")
        self.call("task.edit", id=b, instruction="다음 실행에서 쓸 지시")
        self.submit(arun)
        self.assertIsNone(self.store.active(b))
        with self.assertRaisesRegex(BoardError, "맡긴 주체"):
            self.call("run.review", id=arun["id"], decision="accept", note="사람의 판단")
        self.verify(arun, "reject", "계산을 다시 확인")
        a2 = self.store.active(a)
        self.assertEqual(a2["snapshot"]["rework"]["id"], arun["id"])
        self.assertIsNone(self.store.active(b))
        self.submit(a2)
        self.verify(a2)
        brun = self.store.active(b)
        self.assertEqual(brun["snapshot"]["task"]["instruction"], "B 수행")
        self.assertEqual(brun["snapshot"]["predecessors"][0]["id"], a2["id"])
        self.assertIsNone(self.store.active(reserved))
        reserved_run = self.start(reserved, "manual")
        for run in (brun, crun, human, reserved_run):
            self.submit(run)
            self.verify(run)
        parent = self.store.run(batch["id"])
        self.assertEqual(parent["state"], "review")
        self.assertIn(brun["id"], parent["evidence"])
        self.assertEqual(parent["links"], ["proof.md"])
        with self.assertRaisesRegex(BoardError, "담당 범위"):
            self.call("run.review", actor=batch["id"], id=batch["id"], decision="accept", note="스스로 완료")
        self.verify(parent)
        self.assertEqual(self.store.task(root)["status"], "awaiting")

    def test_parent_handoff_keeps_existing_human_child_and_execution(self):
        parent = self.task("개인 기획")
        hand = self.task("사람", parent)
        rest = self.task("남은 작업", parent)
        original = self.start(parent, "manual")
        assigned = self.start(hand, "manual")
        batch = self.start(parent, "batch")
        self.assertEqual(self.store.run(original["id"])["state"], "handed_off")
        self.assertEqual(batch["snapshot"]["handoff_from"], original["id"])
        self.assertEqual(self.store.active(hand)["id"], assigned["id"])
        self.assertEqual(self.store.active(rest)["batch_id"], batch["id"])

    def test_rejected_individual_not_taken_by_batch_and_manual_rollup(self):
        root = self.task("독립 검토")
        child = self.task("개별", root)
        individual = self.start(child, "delegate")
        self.submit(individual)
        self.verify(individual, "reject", "보완")
        batch = self.start(root, "batch")
        self.assertIsNone(self.store.active(child))
        followup = self.start(child, "delegate")
        self.assertIsNone(followup["batch_id"])
        self.submit(followup)
        self.verify(followup)
        self.assertEqual(self.store.run(batch["id"])["state"], "review")
        root2 = self.task("사람의 취합")
        direct = self.start(self.task("직접", root2), "manual")
        self.submit(direct)
        self.verify(direct)
        aggregate = self.store.active(root2)
        self.assertEqual((aggregate["mode"],aggregate["state"]), ("aggregate","review"))

    def test_dependencies_require_same_level_no_cycles_and_verified_root(self):
        x,y,z = [self.task(k) for k in ("x","y","z")]
        self.call("task.depend", id=z, after=[y])
        self.call("task.depend", id=y, after=[x])
        with self.assertRaisesRegex(BoardError, "순환"):
            self.call("task.depend", id=x, after=[z])
        child = self.task("child", z)
        with self.assertRaisesRegex(BoardError, "같은 단계"):
            self.call("task.depend", id=child, after=[x])
        with self.assertRaisesRegex(BoardError, "선행"):
            self.start(child,"manual")
        self.call("task.depend", id=z, after=[])
        self.start(child,"manual")

    def test_concurrent_clicks_and_retry_after_commit_share_one_run(self):
        task = self.task("경쟁")
        barrier = threading.Barrier(6)
        def launch(i):
            with Store(self.path) as store:
                barrier.wait(timeout=8)
                return invoke(store, "run.start", {"task_id":task, "mode":"delegate", "request_id":str(i%3)},
                              wake=False)["id"]
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            ids = list(pool.map(launch, range(6)))
        self.assertEqual(len(set(ids)), 1)
        self.assertEqual(len(self.store.rows("SELECT id FROM jobs WHERE kind='launch'")), 1)
        run = self.store.run(ids[0])
        self.submit(run)
        self.verify(run,"reject","재수행")
        self.assertEqual(self.start(task,"delegate",request_id="0")["id"],run["id"])
        with self.assertRaisesRegex(BoardError, "다른 요청"):
            self.start(task, "manual", request_id="0")

    def test_coordinator_receipt_settles_after_external_mcp_review(self):
        root = self.task("상위")
        children = [self.task(k, root) for k in ("A","C")]
        batch = self.start(root,"batch")
        self.store.db.execute("UPDATE runs SET agent_id=id WHERE id=?", (batch["id"],))
        runs = [self.store.active(c) for c in children]
        for run in runs:
            self.submit(run)
        in_flight = self.store.one("SELECT * FROM jobs WHERE kind='verify' AND run_id=?", runs[0]["id"])
        in_flight["phase"]="observe"
        self.verify(runs[0], note="MCP에서 검증한 근거")
        with self.store.transaction():
            state = worker.apply_reply(self.store, in_flight, {"status":"idle","output":{
                "run_id":runs[0]["id"],"decision":"reject","note":"늦게 도착한 다른 문구"}})
        self.assertEqual(state, "done")
        self.assertEqual(self.store.run(runs[0]["id"])["review_note"],"MCP에서 검증한 근거")
        self.assertEqual([j["run_id"] for j in worker.due_jobs(self.store) if j["kind"]=="verify"],[runs[1]["id"]])

    def test_lost_create_response_replays_identical_envelope_and_checks_binding(self):
        with patch.dict(os.environ, WORKBOARD_EXECUTOR=str(Path(__file__).with_name("executor_fixture.py"))):
            plan = self.start(self.task("기획 복구"), "plan")
        job = self.store.one("SELECT * FROM jobs WHERE run_id=?", plan["id"])
        Path(str(self.path)+".drop").touch()
        worker.deliver(self.path, job)
        self.assertIsNone(self.store.run(plan["id"])["agent_id"])
        self.assertIn("response lost", self.store.run(plan["id"])["deliveries"][0]["error"])
        self.call("task.edit",id=plan["task_id"],spec="수정된 초안")
        # Simulate a process upgrade between the daemon commit and local acknowledgment.
        with patch.object(worker, "launch_prompt", return_value="새 버전의 프롬프트"):
            worker.deliver(self.path, job)
        linked = self.store.run(plan["id"])
        self.assertEqual(linked["agent_id"],plan["id"])
        actual = json.loads(Path(str(self.path)+".executor").read_text())
        self.assertEqual(len(actual["agents"]),1)
        self.assertEqual(len(actual["messages"]),1)
        self.assertTrue(Path(plan["snapshot"]["cwd"]).is_dir())
        same = self.start(plan["task_id"],"plan")
        self.assertEqual(same["id"],plan["id"])
        check = self.store.one("SELECT * FROM jobs WHERE kind='reconnect'")
        Path(str(self.path)+".wrong-id").touch()
        worker.deliver(self.path,check)
        self.assertIn("실행 ID 연결",self.store.run(plan["id"])["deliveries"][-1]["error"])
        Path(str(self.path)+".wrong-id").unlink()
        worker.deliver(self.path,check)
        self.assertEqual(self.store.run(plan["id"])["deliveries"][-1]["phase"],"done")
