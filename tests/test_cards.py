import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from board import mcp
from board.api import OPERATIONS, invoke
from board.db import BoardError, Store, dump


class CardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.store = Store(self.root / "board.db")
        self.addCleanup(self.store.db.close)
        self.pid = self.call("project.create", title="프로젝트")["id"]

    def call(self, operation, **args):
        return invoke(self.store, operation, args, wake=False)

    def card(self, title="카드", **fields):
        return self.call("task.create", project_id=self.pid, title=title, **fields)["id"]

    def test_project_folders_are_saved_together_or_not_at_all(self):
        paths = [str(self.root / name) for name in ("server", "site")]
        for path in paths:
            Path(path).mkdir()
        project = self.call("project.edit", id=self.pid, cwd=str(self.root), work_paths=paths + paths)
        self.assertEqual(project["work_paths"], paths)
        with self.assertRaises(BoardError):
            self.call("project.edit", id=self.pid, title="실패", work_paths=["missing"])
        self.assertEqual(self.call("project.show", id=self.pid), project)

    def test_dependencies_stay_on_one_level_without_cycles(self):
        x, y, z = (self.card(k) for k in "xyz")
        self.call("task.depend", id=z, after=[y])
        self.call("task.depend", id=y, after=[x])
        with self.assertRaisesRegex(BoardError, "순환"):
            self.call("task.depend", id=x, after=[z])
        with self.assertRaisesRegex(BoardError, "같은 단계"):
            self.call("task.depend", id=self.card("child", parent_id=z), after=[x])

    def test_deleting_a_subtree_checks_the_revision_and_releases_followers(self):
        parent = self.card("묶음")
        self.card("하위", parent_id=parent)
        follower = self.card("후속")
        self.call("task.depend", id=follower, after=[parent])
        self.history(parent)
        self.call("task.edit", id=parent, title="최신 제목")
        with self.assertRaises(BoardError) as stale:
            self.call("task.delete", id=parent, expected_revision=1)
        self.assertEqual(stale.exception.code, "stale_revision")
        self.assertEqual(self.call("task.delete", id=parent, expected_revision=2)["deleted_cards"], 2)
        self.assertEqual((self.store.task(follower)["after"], self.store.task(follower)["revision"]), ([], 3))
        self.assertEqual(self.store.rows("SELECT * FROM runs"), [])
        self.assertEqual(self.store.rows("PRAGMA foreign_key_check"), [])

    def test_period_uses_the_latest_activity_of_a_card_and_its_children(self):
        clock = datetime.now(timezone.utc).replace(microsecond=0)
        stamp = lambda hours: (clock - timedelta(hours=hours)).isoformat(timespec="milliseconds")
        def aged(title, hours, **fields):
            id = self.card(title, **fields)
            self.store.db.execute("UPDATE tasks SET created_at=? WHERE id=?", (stamp(hours), id))
            return id
        edge, outside, old = aged("경계", 24), aged("밖", 25), aged("오래됨", 200)
        parent = aged("부모", 240)
        aged("최근 자식", 1, parent_id=parent)
        with patch("board.db.now", return_value=stamp(0)):
            shown = lambda period: set(self.call("board.kanban", period=period)["visible_roots"])
            self.assertEqual(shown("24h"), {edge, parent})
            self.assertEqual(shown("7d"), {edge, outside, parent})
            self.assertEqual(shown("all"), {edge, outside, old, parent})
            self.call("task.edit", id=old, title="편집")
            self.assertIn(old, shown("24h"))

    def test_period_includes_session_hold_resume_and_close_activities(self):
        clock = datetime.now(timezone.utc).replace(microsecond=0)
        stamp = lambda hours: (clock - timedelta(hours=hours)).isoformat(timespec="milliseconds")
        def aged_running(title, hours):
            id = self.card(title)
            self.store.status(id, "running")
            self.store.db.execute("UPDATE tasks SET created_at=?, changed_at=? WHERE id=?", (stamp(hours), stamp(hours), id))
            self.store.db.execute("INSERT INTO task_sessions VALUES(?,?,?,?,NULL)",
                                 (f"s-{id}", id, "paseo://h/h/agent/a", stamp(hours)))
            return id
        held_card = aged_running("보류", 240)
        resumed_card = aged_running("재개", 240)
        closed_q_card = aged_running("닫힘", 240)
        # An already-held old card resumed today becomes visible via changed_at.
        self.store.db.execute("INSERT INTO task_holds VALUES(?,'이유',?)", (resumed_card, stamp(240)))
        self.store.db.execute("UPDATE tasks SET changed_at=? WHERE id=?", (stamp(240), resumed_card))
        # An awaiting card with two open questions keeps status='awaiting' when only one is closed.
        self.store.status(closed_q_card, "awaiting")
        q1 = self.call("decision.register", request_id="q1", task_id=closed_q_card, question="질문1",
                       impact="영향", recommendation="가", po_chat_url="paseo://h/h/agent/a", options=["가", "나"])
        self.call("decision.register", request_id="q2", task_id=closed_q_card, question="질문2",
                  impact="영향", recommendation="가", po_chat_url="paseo://h/h/agent/a", options=["가", "나"])
        self.store.db.execute("UPDATE decisions SET created_at=? WHERE json_extract(context,'$.task_id')=?",
                              (stamp(240), closed_q_card))
        self.store.db.execute("UPDATE tasks SET changed_at=? WHERE id=?", (stamp(240), closed_q_card))
        with patch("board.db.now", return_value=stamp(1)), \
             patch("board.sessions.now", return_value=stamp(1)), \
             patch("board.decisions.now", return_value=stamp(1)):
            self.call("task.hold", id=held_card, reason="대기")
            self.call("task.resume", id=resumed_card)
            self.call("decision.close", id=q1["id"], reason="채팅에서 답함")
        with patch("board.db.now", return_value=stamp(0)):
            visible = set(self.call("board.kanban", period="24h")["visible_roots"])
            self.assertEqual(visible, {held_card, resumed_card, closed_q_card})

    def test_kanban_summary_view_omits_heavy_body_fields(self):
        parent = self.card("상위", spec="긴 명세", acceptance="인수조건", links=["https://example.com"])
        child = self.card("하위", parent_id=parent, grade="B", instruction="지시")
        summary = self.call("board.kanban", period="all", view="summary")
        full = self.call("board.kanban", period="all", view="full")
        self.assertEqual(summary["visible_roots"], full["visible_roots"])
        by_id = {c["id"]: c for c in summary["cards"]}
        self.assertEqual((by_id[parent]["title"], by_id[child]["grade"], by_id[child]["parent_id"]), ("상위", "B", parent))
        self.assertNotIn("spec", by_id[parent])
        self.assertNotIn("instruction", by_id[child])
        self.assertEqual([c["id"] for c in self.call("task.show", id=parent)["children"]], [child])

    def history(self, id, state="accepted", mode="delegate", run="r1"):
        self.store.db.execute("""INSERT INTO runs(id,task_id,mode,state,snapshot,result,evidence,links,review_note,chat_url,agent_id,created_at)
                                 VALUES(?,?,?,?,'{"task":{}}','결과','근거','["/a"]','검수','paseo://h/h/agent/po','po','2026-12-10')""",
                              (run, id, mode, state))

    def test_earlier_results_and_questions_stay_readable(self):
        id = self.card()
        self.store.db.execute("UPDATE tasks SET status='done',body=json_set(body,'$.completion_kind','development') WHERE id=?", (id,))
        self.history(id)
        context = {"task_id": id, "run_id": "r1", "completion": {"kind": "result"}, "reason": "사유"}
        self.store.db.execute("""INSERT INTO decisions(id,request_id,context,question,impact,options,recommendation,po_chat_url,
                                 created_at,answer,answer_kind) VALUES('d','k',?,'완료할까요?','영향','["예"]','권고','','2026','예','choice')""",
                              (dump(context),))
        self.store.db.execute("""INSERT INTO completion_reviews(run_id,decision_id,proof,pr_urls,completed_at)
                                 VALUES('r1','d','[{"commit":"abc"}]','["https://example.com/pull/1"]','2026-12-11')""")
        shown = self.call("task.show", id=id)
        self.assertEqual(shown["completion"], {"completed_at": "2026-12-11", "pr_urls": ["https://example.com/pull/1"],
                                               "proof": [{"commit": "abc"}]})
        self.assertEqual((shown["runs"][0]["result"], shown["runs"][0]["links"], shown["runs"][0]["review_note"]), ("결과", ["/a"], "검수"))
        self.assertEqual((shown["questions"][0]["answer"], shown["questions"][0]["context"]["reason"]), ("예", "사유"))
        self.assertIsNone(shown["flow"])

    def test_unfinished_cards_of_earlier_builds_continue_with_a_session(self):
        for stored, seen in (("planning", "todo"), ("ready", "todo"), ("review", "awaiting")):
            id = self.card(stored)
            self.store.status(id, stored)
            self.assertEqual(self.call("task.show", id=id)["status"], seen)
            self.call("task.attach", id=id, chat_url="paseo://h/h/agent/a")
            self.assertEqual(self.call("task.show", id=id)["status"], "running")

    def test_no_entry_point_offers_execution_and_old_run_sessions_only_read(self):
        self.assertFalse([name for name in OPERATIONS if name.startswith("run.")])
        tools = mcp.response({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, self.store)["result"]["tools"]
        self.assertFalse({"run_start", "task_ready", "task_assign", "task_chooseModel"} & {tool["name"] for tool in tools})
        self.assertEqual({tool["name"] for tool in tools} & {"task_hold", "task_resume", "task_finish"}, set())
        id = self.card()
        ask = lambda name, args: mcp.response({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                                               "params": {"name": name, "arguments": args}}, self.store, "old-run")["result"]
        self.assertEqual(json.loads(ask("task_show", {"id": id})["content"][0]["text"])["id"], id)
        self.assertIn("종료", ask("task_edit", {"id": id, "title": "변경"})["content"][0]["text"])


if __name__ == "__main__":
    unittest.main()
