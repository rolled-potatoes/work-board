import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path

BIN = Path(__file__).resolve().parents[1] / "workboard"


class SurfaceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        self.env = {**os.environ, "WORKBOARD_DB":str(self.dir / "board.db")}
        self.env.pop("WORKBOARD_RUN_ID", None)

    def cli(self, *args):
        p = subprocess.run([str(BIN), *args], env=self.env, text=True, capture_output=True, timeout=15)
        self.assertEqual(p.returncode,0,p.stdout+p.stderr)
        return json.loads(p.stdout)

    def mcp(self, *packets):
        raw = "".join(json.dumps({"jsonrpc":"2.0",**packet})+"\n" for packet in packets)
        p = subprocess.run([str(BIN),"mcp"],env=self.env,input=raw,text=True,capture_output=True,timeout=15)
        self.assertEqual(p.returncode,0,p.stderr)
        return [json.loads(line) for line in p.stdout.splitlines()]

    def test_cli_registers_multiline_decision_detail_for_mcp(self):
        project = self.cli("project", "create", "결정 질문 시험")
        task = self.cli("task", "create", project["id"], "등록 계약")
        detail = "현행은 수동 처리.\n제안은 저장 직후 자동 처리."
        question = self.cli("decision", "register", "detail-1", task["id"], "언제 처리할까요?",
                            "처리 시작 시점", "저장 직후 권고", "paseo://h/other/agent/po",
                            "저장 직후", "종료 후", "--detail", detail)
        reply, = self.mcp({"id": 1, "method": "tools/call", "params": {"name": "decision_list"}})
        self.assertEqual(json.loads(reply["result"]["content"][0]["text"]), [question])
        self.assertEqual(question["context"]["detail"], detail)
        closed = self.cli("decision", "close", question["id"], "채팅에서 답함", "--answer", "저장 직후")
        self.assertEqual((closed["answer"], closed["delivery"]), ("저장 직후", "local"))
        reply, = self.mcp({"id": 2, "method": "tools/list"})
        self.assertIn("decision_close", {tool["name"] for tool in reply["result"]["tools"]})

    def test_one_session_works_a_card_through_mcp_and_the_user_closes_it(self):
        p = self.cli("project", "create", "한 세션")
        t = self.cli("task", "create", p["id"], "한 줄")
        me = "paseo://h/host/agent/me"
        call = lambda request, name, **args: {"id": request, "method": "tools/call", "params": {"name": name, "arguments": args}}
        replies = self.mcp(
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
            {"method": "notifications/initialized"},
            call(2, "task_attach", id=t["id"], chat_url=me),
            call(3, "task_report", id=t["id"], chat_url=me, playbook="조사·답변", step="4/4 답변", done="확인", next="없음"),
            call(4, "task_edit", id=t["id"], title="", expected_revision=1), call(5, "unknown"))
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual(json.loads(replies[1]["result"]["content"][0]["text"])["status"], "running")
        self.assertFalse(replies[2]["result"].get("isError"))
        self.assertTrue(replies[3]["result"]["isError"])
        self.assertEqual(replies[4]["error"]["code"], -32602)
        self.assertEqual(self.cli("task", "finish", t["id"])["status"], "done")
        self.assertEqual(self.cli("project", "delete", p["id"]), {"id": p["id"], "deleted_cards": 1})

    def install(self, *, source=BIN.parent, check=True):
        env = {**self.env, "HOME": str(self.dir)}
        p = subprocess.run([str(source / "install.sh")], env=env, text=True, capture_output=True, timeout=60)
        if check:
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        return p

    def test_install_stops_for_open_runs_and_removes_retired_files(self):
        installed = self.dir / ".local/share/workboard"
        (installed / "board").mkdir(parents=True)
        (installed / "web").mkdir()
        (installed / "board/workflow.py").write_text("old\n")
        p = self.cli("project", "create", "기존")
        t = self.cli("task", "create", p["id"], "진행 중인 카드")
        with sqlite3.connect(self.env["WORKBOARD_DB"]) as db:
            db.create_function("workboard_now", 0, lambda: "2026")
            db.execute("UPDATE tasks SET status='running' WHERE id=?", (t["id"],))
            db.execute("INSERT INTO runs(id,task_id,mode,state,snapshot,created_at) VALUES('r',?,'delegate','working','{}','2026')", (t["id"],))
        db.close()
        stopped = self.install(check=False)
        self.assertEqual(stopped.returncode, 1)
        self.assertIn("진행 중인 카드", stopped.stderr)
        self.assertTrue((installed / "board/workflow.py").exists())
        with sqlite3.connect(self.env["WORKBOARD_DB"]) as db:
            db.execute("UPDATE runs SET state='accepted'")
        db.close()
        self.install()
        # A copy that fails midway keeps the installed version usable.
        broken = self.dir / "source"
        shutil.copytree(BIN.parent, broken, ignore=shutil.ignore_patterns("node_modules", ".git", "__pycache__"))
        (broken / "README.md").unlink()
        self.assertNotEqual(self.install(source=broken, check=False).returncode, 0)
        self.assertIn('"total":', subprocess.run([str(self.dir / ".local/bin/workboard"), "board", "counts"],
                                                 env=self.env, text=True, capture_output=True).stdout)
        self.assertEqual([p.name for p in installed.iterdir() if p.name.startswith(".install")], [])
        self.assertFalse((installed / "board/workflow.py").exists())
        self.assertFalse((installed / "web").exists())
        self.assertTrue((installed / "board/sessions.py").exists())

        # Notice when updating CLI without --paseo while an existing Paseo plugin directory is present.
        (installed / "paseo").mkdir(parents=True)
        cli_only = self.install()
        self.assertIn("--paseo", cli_only.stdout)

        # Updating stops an existing `rpc --stream` process started via the $bin symlink path.
        bin_path = self.dir / ".local/bin/workboard"
        stream_proc = subprocess.Popen([str(bin_path), "rpc", "--stream"], env=self.env,
                                       stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            stream_proc.stdin.write(json.dumps({"id": 1, "op": "board.counts", "args": {}}) + "\n")
            stream_proc.stdin.flush()
            self.assertEqual(json.loads(stream_proc.stdout.readline())["id"], 1)
            self.install()
            self.assertIsNotNone(stream_proc.wait(timeout=5))
        finally:
            if stream_proc.poll() is None:
                stream_proc.kill()
                stream_proc.wait()
            stream_proc.stdin.close()
            stream_proc.stdout.close()
            stream_proc.stderr.close()

    def test_rpc_stream_handles_multiple_requests_and_errors(self):
        raw = "\n".join([
            json.dumps({"id": 1, "op": "project.create", "args": {"title": "스트림"}}),
            json.dumps({"id": 2, "op": "unknown.op", "args": {}}),
            json.dumps({"id": 3, "op": "board.counts", "args": {}}),
        ]) + "\n"
        p = subprocess.run([str(BIN), "rpc", "--stream"], env=self.env, input=raw, text=True, capture_output=True, timeout=15)
        self.assertEqual(p.returncode, 0, p.stderr)
        replies = [json.loads(line) for line in p.stdout.splitlines()]
        self.assertEqual([r["id"] for r in replies], [1, 2, 3])
        self.assertEqual(replies[0]["result"]["title"], "스트림")
        self.assertEqual(replies[1]["error"]["code"], "invalid")
        self.assertEqual(replies[2]["result"]["total"], 0)


if __name__ == "__main__":
    unittest.main()
