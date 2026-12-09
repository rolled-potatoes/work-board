import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from board.api import invoke
from board.db import Store, dump, now, uid


class AssignedPoTest(unittest.TestCase):
    def test_recorded_po_in_list_and_detail(self):
        with tempfile.TemporaryDirectory() as path, Store(Path(path) / "board.db") as s, patch.dict(
            "os.environ", WORKBOARD_RUN_ID=""
        ):
            def call(op, **args):
                return invoke(s, op, args, wake=False)

            project = call("project.create", title="Board")["id"]

            def card(title, parent=None):
                args = {"parent_id": parent} if parent else {}
                return call("task.create", project_id=project, title=title, **args)["id"]

            def run(task, mode, snapshot=None, url=None, batch=None):
                key = uid()
                s.db.execute("""INSERT INTO runs(id,task_id,mode,state,snapshot,executor,chat_url,batch_id,created_at)
                                VALUES(?,?,?,'accepted',?,'paseo',?,?,?)""",
                             (key, task, mode, dump(snapshot or {}), url, batch, now()))
                return key

            address = "paseo://h/stored/agent/po"
            parent = card("Parent")
            plan = run(parent, "plan", url=address)
            child = card("Explicit child", parent)
            worker = run(child, "delegate", {"review_run": plan})
            waiting = card("Own plan pending", parent)
            run(waiting, "delegate", {"review_run": plan})
            run(waiting, "plan")
            human = card("Human review", parent)
            run(human, "delegate", {"review_run": plan, "reviewer": "human"})
            batch = card("Batch review", parent)
            run(batch, "delegate", {"review_run": plan}, batch=run(parent, "batch"))
            conflict = card("Conflicting plan", parent)
            run(conflict, "delegate", {"review_run": run(card("Unrelated"), "plan", url=address)})
            unassigned = card("No execution", parent)
            retried = card("Manual after individual", parent)
            run(retried, "delegate", {"review_run": plan})
            run(retried, "manual")

            call("project.archive", id=project)
            statements = []
            s.db.set_trace_callback(statements.append)
            listed = {item["id"]: item for item in call("task.list", project_id=project)}
            self.assertEqual(5, sum(query.lstrip().upper().startswith("SELECT") for query in statements))
            s.db.set_trace_callback(None)
            for key, item in listed.items():
                self.assertEqual(item["assigned_po"], call("task.show", id=key)["assigned_po"])
            detail = call("task.show", id=parent)
            self.assertEqual("own", listed[parent]["assigned_po"]["source"])
            self.assertEqual({"status": "recorded", "source": "parent", "chat_url": address, "agent_id": None},
                             listed[child]["assigned_po"])
            self.assertEqual(listed[child]["assigned_po"],
                             next(item for item in detail["children"] if item["id"] == child)["assigned_po"])
            self.assertEqual(worker, call("task.show", id=child)["runs"][0]["id"])
            self.assertEqual({"status": "pending"}, listed[waiting]["assigned_po"])
            for key in (human, batch, conflict, unassigned, retried):
                self.assertEqual({"status": "unassigned"}, listed[key]["assigned_po"])
