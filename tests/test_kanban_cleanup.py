import os
import subprocess
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from board import auto_cleanup, integration
from board.api import invoke
from board.completion import CONFIRM, DIRECT
from board.db import BoardError, Store


class KanbanCleanupTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = Store(self.root / "board.db")
        self.addCleanup(self.store.db.close)
        self.project = self.call("project.create", title="격리 검증")["id"]
        self.clock = datetime(2026, 12, 9, 8, tzinfo=timezone.utc)

    def call(self, name, **args):
        return invoke(self.store, name, args, wake=False)

    def card(self, title, hours=0, ms=0, **fields):
        at = (self.clock - timedelta(hours=hours, milliseconds=ms)).isoformat(timespec="milliseconds")
        task = self.call("task.create", project_id=self.project, title=title, instruction="실행",
                         acceptance="검수", **fields)["id"]
        self.store.db.execute("UPDATE tasks SET created_at=? WHERE id=?", (at, task))
        return task

    def accept(self, task, links=()):
        run = self.call("run.start", task_id=task, mode="manual")["id"]
        self.call("run.submit", id=run, result="결과", evidence="검증", result_links=list(links))
        self.call("run.review", id=run, decision="accept", note="검수")
        return run

    def test_utc_bounds_children_old_running_and_no_op(self):
        recent = self.card("24시간 안", 24, -1)
        edge = self.card("24시간 경계", 24)
        outside = self.card("24시간 밖", 24, 1)
        week = self.card("168시간 경계", 168)
        week_inside = self.card("168시간 안", 168, -1)
        stale = self.card("168시간 밖", 168, 1)
        current = self.card("현재")
        future = self.card("미래", ms=-1)
        old_running = self.card("오래된 진행", 192)
        with patch("board.db.now", return_value="2026-12-01T08:00:00.000+00:00"):
            self.store.status(old_running, "running")
        parent = self.card("오래된 부모", 240)
        child = self.card("최근 자식", 1, parent_id=parent)
        self.card("오래된 자식", 240, parent_id=parent)
        changed = self.card("최근 편집", 240)
        stamp = self.clock.isoformat(timespec="milliseconds")
        with patch("board.db.now", return_value=stamp):
            self.call("task.edit", id=changed, title="편집한 제목")
            day = self.call("board.kanban", period="24h")
            self.assertEqual(set(day["visible_roots"]), {recent, edge, current, parent, changed})
            self.assertEqual(set(self.call("board.kanban", period="7d")["visible_roots"]),
                             {recent, edge, outside, week, week_inside, current, parent, changed})
            self.assertTrue({old_running, stale, future} <= set(self.call("board.kanban", period="all")["visible_roots"]))
            self.assertEqual(len(self.call("task.show", id=parent)["children"]), 2)
            self.assertNotIn(child, day["visible_roots"])
        self.call("task.edit", id=changed, title="편집한 제목")
        self.call("task.show", id=changed)
        self.assertEqual(self.store.task(changed)["changed_at"], stamp)
        self.assertIsNone(self.store.task(stale)["changed_at"])

    def git(self, repo, *args):
        return subprocess.check_output(["git", "-C", str(repo), *args], text=True,
                                       stderr=subprocess.DEVNULL).strip()

    def test_completed_github_target_resolves_origin_ssh_alias_before_removal(self):
        repo = self.root / "repo"
        repo.mkdir()
        ssh_config = self.root / "ssh_config"
        ssh_config.write_text(
            "Host work-alias other-port proxied\n"
            "    HostName github.com\n"
            "Host other-port\n"
            "    Port 2222\n"
            "Host proxied\n"
            "    ProxyCommand false\n"
            "Host other-host\n"
            "    HostName git.example.invalid\n"
        )
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        env.update(GIT_CONFIG_GLOBAL=str(self.root / "git_config"), GIT_CONFIG_NOSYSTEM="1")
        process_run = subprocess.run

        def isolated_ssh(args, **kwargs):
            if args[:2] == ["ssh", "-G"]:
                args = [*args[:2], "-F", str(ssh_config), *args[2:]]
            return process_run(args, **kwargs)

        with patch.dict(os.environ, env, clear=True), patch("subprocess.run", side_effect=isolated_ssh):
            self.git(repo, "init", "-b", "main")
            self.git(repo, "config", "user.email", "fixture@example.invalid")
            self.git(repo, "config", "user.name", "Fixture")
            self.git(repo, "config", "url.git@work-alias:.insteadOf", "fixture:")
            (repo / "result").write_text("검수한 파일")
            self.git(repo, "add", "result")
            self.git(repo, "commit", "-m", "fixture")
            reviewed = self.git(repo, "rev-parse", "HEAD")
            self.git(repo, "remote", "add", "origin", "fixture:team/repo.git")
            for branch, origin, ssh_command, should_remove in (
                ("alias", "fixture:team/repo.git", None, True),
                ("ssh-url", "ssh://git@work-alias:22/team/repo.git", None, True),
                ("other-repo", "git@work-alias:other/repo.git", None, False),
                ("other-host", "git@other-host:team/repo.git", None, False),
                ("other-port", "git@other-port:team/repo.git", None, False),
                ("unresolved", "git@unknown-alias:team/repo.git", None, False),
                ("proxied", "git@proxied:team/repo.git", None, False),
                ("overridden", "git@work-alias:team/repo.git", "false", False),
            ):
                with self.subTest(branch=branch):
                    self.git(repo, "remote", "set-url", "origin", origin)
                    tree = self.root / branch
                    self.git(repo, "worktree", "add", "-b", branch, str(tree), "main")
                    task = self.card(branch)
                    run = self.accept(task, [str(tree / "result")])
                    target = dict(repository="https://github.com/team/repo", source_branch=branch,
                                  branch="main", commit=reviewed)
                    decision = self.call("run.requestCompletion", id=run, kind="development", targets=[target])
                    self.call("decision.answer", id=decision["id"], choice=DIRECT)
                    if ssh_command:
                        self.git(repo, "config", "core.sshCommand", ssh_command)
                    branch_ref = dict(ref="refs/heads/main", object=dict(type="commit", sha=reviewed))
                    try:
                        with patch("board.integration.github", return_value=branch_ref) as github:
                            self.call("run.verifyCompletion", id=decision["id"])
                            self.assertTrue(auto_cleanup.deliver_due(self.store))
                            self.assertEqual(github.call_count, 2 if should_remove else 1)
                            self.assertFalse(auto_cleanup.deliver_due(self.store))
                    finally:
                        if ssh_command:
                            self.git(repo, "config", "--unset", "core.sshCommand")
                    detail = self.call("task.show", id=task)
                    resource, = detail["cleanup_resources"]
                    self.assertEqual(resource["state"], "success" if should_remove else "preserved")
                    self.assertEqual(tree.exists(), not should_remove)
                    listing = self.git(repo, "worktree", "list", "--porcelain")
                    self.assertEqual(f"worktree {tree}\n" in listing, not should_remove)
                    self.assertEqual(self.git(repo, "rev-parse", f"refs/heads/{branch}"), reviewed)
                    self.assertEqual(self.store.task(task)["status"], "done")
                    self.assertEqual(self.store.run(run)["links"], [str(tree / "result")])
                    if not should_remove:
                        self.assertEqual((tree / "result").read_text(), "검수한 파일")
                        self.assertIn("반영 근거가 없습니다", resource["reason"])

    def test_completed_direct_merge_removes_only_the_safe_registered_tree(self):
        repo = self.root / "repo"
        repo.mkdir()
        self.git(repo, "init", "-b", "main")
        self.git(repo, "config", "user.email", "fixture@example.invalid")
        self.git(repo, "config", "user.name", "Fixture")
        (repo / ".gitignore").write_text("ignored\n")
        self.git(repo, "add", ".gitignore")
        self.git(repo, "commit", "-m", "fixture")
        for kind in ("clean", "ignored", "untracked", "dirty", "shared", "locked", "unmerged", "moved", "new-head"):
            with self.subTest(kind=kind):
                tree = self.root / kind
                self.git(repo, "worktree", "add", "-b", kind, str(tree), "main")
                task = self.card(kind)
                run = self.accept(task, [str(tree / ".gitignore")])
                reviewed = self.git(tree, "rev-parse", "HEAD")
                decision = self.call("run.requestCompletion", id=run, kind="development", targets=[
                    dict(repository=str(repo), source_branch=kind, branch="main", commit=reviewed)])
                self.assertEqual(auto_cleanup.summary(self.store, task), [])
                self.call("decision.answer", id=decision["id"], choice=DIRECT)
                self.call("run.verifyCompletion", id=decision["id"])
                self.call("run.verifyCompletion", id=decision["id"])
                self.assertEqual(len(auto_cleanup.summary(self.store, task)), 1)
                if kind == "locked":
                    self.git(repo, "worktree", "lock", str(tree))
                if kind in ("ignored", "untracked", "dirty"):
                    (tree / {"ignored": "ignored", "untracked": "new", "dirty": ".gitignore"}[kind]).write_text("preserve")
                if kind == "shared":
                    other_run = self.accept(self.card("다른 카드"), [str(tree / ".gitignore")])
                    other_decision = self.call("run.requestCompletion", id=other_run, kind="result")
                    with patch("board.auto_cleanup.enqueue"):
                        self.call("decision.answer", id=other_decision["id"], choice=CONFIRM)
                    with self.assertRaisesRegex(BoardError, "다른 실행"):
                        self.call("task.cleanup", id=task, worktrees=[str(tree)])
                if kind == "moved":
                    self.git(repo, "worktree", "move", str(tree), str(self.root / "relocated"))
                    tree.mkdir()
                    (tree / "keep").write_text("재사용")
                if kind == "new-head":
                    self.git(tree, "commit", "--allow-empty", "-m", "after review")
                if kind == "unmerged":
                    self.git(repo, "checkout", "--orphan", "scratch")
                    self.git(repo, "commit", "--allow-empty", "-m", "different history")
                    self.git(repo, "branch", "-f", "main", "scratch")
                try:
                    self.assertTrue(auto_cleanup.deliver_due(self.store))
                    resource, = auto_cleanup.summary(self.store, task)
                    self.assertEqual(resource["state"], "success" if kind == "clean" else "preserved")
                    self.assertEqual(tree.exists(), kind != "clean")
                    self.assertTrue(self.git(repo, "show-ref", "--verify", "refs/heads/" + kind))
                    self.assertEqual(self.store.task(task)["status"], "done")
                    self.assertEqual(self.store.run(run)["links"], [str(tree / ".gitignore")])
                    self.assertFalse(auto_cleanup.deliver_due(self.store))
                finally:
                    if kind == "unmerged":
                        self.git(repo, "branch", "-f", "main", reviewed)

    def test_cleanup_preserves_unsafe_git_candidates_and_retries_verification(self):
        repo = self.root / "repo"
        sub = self.root / "sub"
        for path in (repo, sub):
            path.mkdir()
            self.git(path, "init", "-b", "main")
            self.git(path, "config", "user.email", "fixture@example.invalid")
            self.git(path, "config", "user.name", "Fixture")
            (path / "file").write_text("baseline")
            self.git(path, "add", "file")
            self.git(path, "commit", "-m", "baseline")
        detached, dirty, clean, broken = (self.root / name for name in ("detached", "dirty", "clean", "broken"))
        self.git(repo, "worktree", "add", "--detach", str(detached))
        self.git(repo, "worktree", "add", "-b", "clean", str(clean))
        self.git(repo, "-c", "protocol.file.allow=always", "submodule", "add", str(sub), "nested")
        self.git(repo, "commit", "-am", "register submodule")
        self.git(repo, "worktree", "add", "-b", "dirty", str(dirty))
        self.git(dirty, "-c", "protocol.file.allow=always", "submodule", "update", "--init")
        altered = dirty / "nested" / "file"
        altered.write_text("preserve")
        broken.mkdir()
        (broken / ".git").write_text("gitdir: /missing")
        task = self.card("실제 Git 후보")
        run = self.accept(task, [str(root / "file") for root in (repo, detached, dirty, clean, broken)])
        targets = [dict(repository=str(repo), source_branch=branch, branch=target,
                        commit=self.git(tree, "rev-parse", "HEAD"))
                   for tree, branch, target in ((dirty, "dirty", "dirty"), (clean, "clean", "main"))]
        decision = self.call("run.requestCompletion", id=run, kind="development", targets=targets)
        self.call("decision.answer", id=decision["id"], choice=DIRECT)
        self.call("run.verifyCompletion", id=decision["id"])

        verify = integration.verify
        def offline(proof, pr_url):
            if proof["source_branch"] == "clean":
                raise integration.VerificationUnavailable("fixture timeout")
            return verify(proof, pr_url)

        with patch("board.integration.verify", side_effect=offline):
            while auto_cleanup.deliver_due(self.store):
                pass
        results = {Path(row["resource"]).name: row for row in self.call("task.show", id=task)["cleanup_resources"]}
        for path, expected in ((repo, "주 저장소"), (detached, "분리된 HEAD"),
                               (dirty, "서브모듈"), (broken, "연결 워크트리")):
            self.assertTrue(path.exists())
            self.assertEqual(results[path.name]["state"], "preserved")
            self.assertIn(expected, results[path.name]["reason"])
        self.assertEqual(altered.read_text(), "preserve")
        self.assertEqual(results["clean"]["state"], "waiting")
        self.assertIn("fixture timeout", results["clean"]["reason"])
        with Store(self.store.path) as reopened:
            reopened.db.execute("UPDATE cleanup_resources SET next_at=0")
            self.assertTrue(auto_cleanup.deliver_due(reopened))
            self.assertFalse(auto_cleanup.deliver_due(reopened))
        self.assertFalse(clean.exists())
        listing = self.git(repo, "worktree", "list", "--porcelain")
        self.assertIn(str(detached), listing)
        self.assertIn(str(dirty), listing)
        self.assertNotIn(str(clean), listing)
        self.assertTrue(self.git(repo, "show-ref", "--verify", "refs/heads/clean"))
        self.assertTrue(self.git(repo, "show-ref", "--verify", "refs/heads/dirty"))

    def test_shared_session_never_reaches_archive(self):
        task = self.card("세션 정리")
        run = self.accept(task)
        url = "paseo://h/fixture/agent/session"
        self.store.db.execute("UPDATE runs SET executor='paseo',agent_id='session',chat_url=? WHERE id=?", (url, run))
        question = self.call("run.requestCompletion", id=run, kind="result")
        self.call("decision.answer", id=question["id"], choice=CONFIRM)
        other = self.card("진행 중 세션 참조")
        plan = self.call("run.start", task_id=other, mode="plan")["id"]
        self.store.db.execute("UPDATE runs SET agent_id='session' WHERE id=?", (plan,))
        with patch("board.worker.exchange") as exchange:
            self.assertTrue(auto_cleanup.deliver_due(self.store))
            row, = auto_cleanup.summary(self.store, task)
            self.assertEqual(row["state"], "preserved")
            self.assertIn("공유", row["reason"])
            self.assertEqual(self.call("task.cleanup", id=task)["archived_sessions"], 0)
            exchange.assert_not_called()

    def test_parent_completion_session_retry_and_shared_preservation(self):
        parent = self.card("부모")
        child = self.card("자식", parent_id=parent)
        child_run = self.accept(child)
        parent_run = self.store.active(parent)["id"]
        self.call("run.review", id=parent_run, decision="accept", note="통합 결과")
        url = "paseo://h/fixture/agent/child"
        self.store.db.execute("UPDATE runs SET executor='paseo',agent_id='child',chat_url=? WHERE id=?", (url, child_run))
        self.assertEqual(auto_cleanup.summary(self.store, child), [])
        question = self.call("run.requestCompletion", id=parent_run, kind="result")
        self.call("decision.answer", id=question["id"], choice=CONFIRM)
        self.call("decision.answer", id=question["id"], choice=CONFIRM)
        with patch("board.worker.exchange", side_effect=BoardError("응답 유실")) as exchange:
            for _ in range(auto_cleanup.MAX_ATTEMPTS):
                self.store.db.execute("UPDATE cleanup_resources SET next_at=0")
                self.assertTrue(auto_cleanup.deliver_due(self.store))
            self.assertEqual(exchange.call_count, auto_cleanup.MAX_ATTEMPTS)
        resource, = auto_cleanup.summary(self.store, child)
        self.assertEqual(resource["state"], "failed")
        stamp = self.store.task(child)["changed_at"]
        self.call("task.cleanupRetry", id=child, resource_id=resource["id"])
        with Store(self.store.path) as reopened, patch("board.worker.exchange", return_value={"archived_at": "fixture"}) as exchange:
            self.assertTrue(auto_cleanup.deliver_due(reopened))
            self.assertFalse(auto_cleanup.deliver_due(reopened))
            exchange.assert_called_once()
        self.assertEqual(auto_cleanup.summary(self.store, child)[0]["state"], "success")
        self.assertEqual(self.store.task(child)["changed_at"], stamp)
        self.assertEqual(self.store.task(parent)["status"], "done")
