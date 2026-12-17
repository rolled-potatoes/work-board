import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from board.api import STATUSES, invoke
from board.db import Store


class CountsTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Store(Path(temp.name).resolve() / "board.db")
        self.addCleanup(self.store.db.close)

    def call(self, name, **args):
        return invoke(self.store, name, args, wake=False)

    def card(self, project, status="todo", **fields):
        task = self.call("task.create", project_id=project, title=status, **fields)["id"]
        self.store.status(task, status)
        return task

    def test_counts_open_top_level_cards_of_active_projects_without_period(self):
        one = self.call("project.create", title="하나")["id"]
        two = self.call("project.create", title="둘")["id"]
        gone = self.call("project.create", title="보관")["id"]
        stored = {"todo": 1, "planning": 2, "ready": 3, "running": 4, "review": 5, "awaiting": 6}
        # Earlier statuses count as the current ones the user sees.
        expected = {"todo": 6, "running": 4, "awaiting": 11}
        for status, n in stored.items():
            for i in range(n):
                self.card(one if i % 2 else two, status)
        old = self.card(one, "review")
        old_at = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat(timespec="milliseconds")
        self.store.db.execute("UPDATE tasks SET created_at=?, changed_at=? WHERE id=?", (old_at, old_at, old))
        expected["awaiting"] += 1
        self.card(one, "done")
        parent = self.card(one, "todo")
        for status in ("running", "review", "done"):
            self.card(one, status, parent_id=parent)
        expected["todo"] += 1
        for status in ("review", "awaiting"):
            self.card(gone, status)
        self.call("project.archive", id=gone)
        result = self.call("board.counts")
        self.assertEqual(list(result), ["stages", "total"])
        self.assertEqual(list(result["stages"]), list(STATUSES[:-1]))
        self.assertEqual(result["stages"], expected)
        self.assertEqual(result["total"], sum(expected.values()))
        self.call("project.restore", id=gone)
        self.assertEqual(self.call("board.counts")["stages"]["awaiting"], expected["awaiting"] + 2)

    def test_empty_board_counts_zero_and_takes_no_arguments(self):
        self.assertEqual(self.call("board.counts"), {"stages": dict.fromkeys(STATUSES[:-1], 0), "total": 0})
        with self.assertRaises(Exception):
            self.call("board.counts", period="all")


if __name__ == "__main__":
    unittest.main()
