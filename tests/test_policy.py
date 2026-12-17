import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from board.api import invoke
from board.db import BoardError, Store, dump

CATALOG = {"models": [{"provider": "codex", "model": "m", "efforts": ["low", "high"]}], "errors": []}


class PolicyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Store(Path(temp.name) / "board.db")
        self.addCleanup(self.store.db.close)

    def call(self, operation, **args):
        return invoke(self.store, operation, args, wake=False)

    def edit(self, *candidates, revision=1, catalog=CATALOG):
        with patch("board.worker.exchange", return_value={"agent_id": None, "catalog": catalog}):
            return self.call("board.editModels", grade="B", candidates=list(candidates), expected_revision=revision)

    def test_recommendations_are_edited_per_grade_against_the_host(self):
        self.assertEqual(list(self.call("board.modelPolicy")["grades"]), ["A", "B", "C", "D"])
        saved = self.edit("codex/m@high", "codex/m@low")
        self.assertEqual((saved["revision"], saved["grades"]["B"]), (2, ["codex/m@high", "codex/m@low"]))
        for bad in (("codex/m@max",), ("codex/m@low", "codex/m@low"), ("m",)):
            with self.assertRaises(BoardError):
                self.edit(*bad, revision=2)
        with self.assertRaisesRegex(BoardError, "변경됐습니다"):
            self.edit("codex/m@low", revision=1)
        with self.assertRaisesRegex(BoardError, "조회 실패"):
            self.edit("codex/m@low", revision=2, catalog={"models": [], "errors": [{"provider": "codex", "message": "끊김"}]})
        self.assertEqual(self.call("board.modelPolicy"), saved)

    def test_the_row_of_an_earlier_build_is_read_and_keeps_its_other_cells(self):
        cells = {"A.po": ["codex/a@high"], "B.po": ["codex/b@low"], "C.po": ["codex/c@low"], "D.po": ["codex/d@low"],
                 "B.worker": ["codex/w@low"], "initial.po": ["codex/i@low"]}
        self.store.db.execute("INSERT INTO board_model_policy VALUES(1,7,?,'{}')", (dump(cells),))
        self.assertEqual(self.call("board.modelPolicy")["grades"]["A"], ["codex/a@high"])
        self.edit("codex/m@high", revision=7)
        kept = json.loads(self.store.one("SELECT cells FROM board_model_policy")["cells"])
        self.assertEqual((kept["B.po"], kept["B.worker"], kept["initial.po"]), (["codex/m@high"], ["codex/w@low"], ["codex/i@low"]))


if __name__ == "__main__":
    unittest.main()
