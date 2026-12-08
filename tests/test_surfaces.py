import json
import os
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

BIN = Path(__file__).resolve().parents[1] / "workboard"
FIXTURE = Path(__file__).with_name("executor_fixture.py").resolve()


class SurfaceTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name).resolve()
        self.env = {**os.environ, "WORKBOARD_DB":str(self.dir / "board.db"), "WORKBOARD_EXECUTOR":str(FIXTURE)}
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

    def start_web(self):
        p = subprocess.Popen([str(BIN),"serve","--port","0"],env=self.env,stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE,text=True)
        def stop():
            if p.poll() is None:
                p.terminate()
            p.wait(timeout=6)
            p.stdout.close()
            p.stderr.close()
        self.addCleanup(stop)
        self.url = p.stdout.readline().strip()
        self.assertTrue(self.url.startswith("http://127.0.0.1:"),p.stderr.read() if not self.url else self.url)
        return p

    def web(self, op, args=None, headers=None):
        data=json.dumps({"op":op,"args":args or {}}).encode()
        req=urllib.request.Request(self.url+"/api",data=data,headers={"Content-Type":"application/json",**(headers or {})})
        with urllib.request.urlopen(req,timeout=8) as r:
            return json.load(r)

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

    def test_stdio_negotiation_error_and_manual_round_trip(self):
        p=self.cli("project","create","수동")
        t=self.cli("task","create",p["id"],"한 줄")
        calls=self.mcp(
            {"id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}},
            {"method":"notifications/initialized"},{"id":2,"method":"tools/list"},
            {"id":3,"method":"tools/call","params":{"name":"task_edit","arguments":{
                "id":t["id"],"instruction":"기록","acceptance":"목적 확인","expected_revision":1}}},
            {"id":4,"method":"tools/call","params":{"name":"task_edit","arguments":{
                "id":t["id"],"expected_revision":1}}},
            {"id":5,"method":"tools/call","params":{"name":"unknown"}})
        self.assertEqual([r["id"] for r in calls], [1,2,3,4,5])
        self.assertEqual(calls[0]["result"]["protocolVersion"],"2025-06-18")
        tools = {x["name"] for x in calls[1]["result"]["tools"]}
        self.assertTrue({"run_start", "task_delete", "project_delete"} <= tools)
        self.assertEqual(json.loads(calls[2]["result"]["content"][0]["text"])["revision"],2)
        self.assertTrue(calls[3]["result"]["isError"])
        self.assertEqual(calls[4]["error"]["code"],-32602)
        self.start_web()
        self.assertEqual(self.web("task.show",{"id":t["id"]})["instruction"],"기록")
        r=self.web("run.start",{"task_id":t["id"],"mode":"manual"})
        self.cli("run","submit",r["id"],"한 줄","목적과 비교")
        self.web("run.review",{"id":r["id"],"decision":"accept","note":"검증"})
        self.assertEqual(self.cli("task","show",t["id"])["status"],"awaiting")
        decision = self.cli("run", "requestCompletion", r["id"], "result")
        saved = self.mcp({"id": 1, "method": "tools/call", "params": {"name": "decision_answer",
                         "arguments": {"id": decision["id"], "choice": "결과 확인·완료"}}})
        self.assertFalse(saved[0]["result"].get("isError"))
        self.assertEqual(self.web("task.show", {"id": t["id"]})["status"], "done")
        self.assertFalse((self.dir / "board.db.executor").exists())
        for headers in [{"Origin":"https://unrelated.invalid"},{"Host":"unrelated.invalid"}]:
            with self.assertRaises(urllib.error.HTTPError) as failure:
                self.web("project.create",{"title":"외부 요청"},headers)
            self.assertEqual(failure.exception.code,403)
            failure.exception.close()
        self.assertEqual(len(self.cli("project","list")),1)

    def test_delete_round_trip_across_real_entry_points(self):
        self.start_web()
        project = self.web("project.create", {"title": "정리"})
        parent = self.cli("task", "create", project["id"], "묶음")
        self.web("task.create", {"project_id": project["id"], "parent_id": parent["id"], "title": "하위"})
        deleted = self.mcp({"id": 1, "method": "tools/call", "params": {
            "name": "task_delete", "arguments": {"id": parent["id"], "expected_revision": 1}}})
        self.assertEqual(json.loads(deleted[0]["result"]["content"][0]["text"])["deleted_cards"], 2)
        self.assertEqual(self.web("task.list", {"project_id": project["id"]}), [])
        self.assertEqual(self.cli("project", "delete", project["id"]), {"id": project["id"], "deleted_cards": 0})
        self.assertEqual(self.web("project.list"), [])

    def test_batch_runs_after_web_process_exits_and_delivery_ack_is_lost(self):
        project=self.cli("project","create","백그라운드")
        parent=self.cli("task","create",project["id"],"상위","--grade","C")
        task_ids=[]
        for title in "ABC":
            t=self.cli("task","create",project["id"],title,"--parent-id",parent["id"],"--grade","C","--instruction",title,"--acceptance","검사")
            task_ids.append(t["id"])
        self.cli("task","depend",task_ids[1],task_ids[0])
        server=self.start_web()
        (self.dir/"board.db.drop").touch()
        batch=self.web("run.start",{"task_id":parent["id"],"mode":"batch","request_id":"one-click"})
        server.terminate()
        server.wait(timeout=5)
        deadline=time.monotonic()+45
        while time.monotonic()<deadline:
            r=self.cli("run","show",batch["id"])
            if r["state"]=="review":
                break
            time.sleep(.5)
        self.assertEqual(r["state"],"review",r["deliveries"])
        children=[self.cli("run","list",id) for id in task_ids]
        self.assertTrue(all(len(history)==1 and history[0]["state"]=="accepted" for history in children))
        a,b,c=[h[0] for h in children]
        self.assertLessEqual(a["reviewed_at"],b["created_at"])
        self.assertLess(c["created_at"],a["reviewed_at"])
        self.assertEqual(self.cli("run","start",parent["id"],"batch","--request-id","one-click")["id"],batch["id"])
        self.cli("run","review",batch["id"],"accept","전체 검증")
        data=json.loads((self.dir/"board.db.executor").read_text())
        self.assertEqual(len(data["agents"]),4)
        self.assertEqual(len(data["messages"]),7)
        self.assertEqual(self.cli("task","show",parent["id"])["status"],"awaiting")
