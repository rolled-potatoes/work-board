#!/usr/bin/env python3
"""Test daemon with durable creation/message receipts and controllable response loss."""
import fcntl
import json
import sys
from pathlib import Path

q = json.load(sys.stdin)
path = Path(q["db"] + ".executor")
with open(str(path) + ".lock", "a") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    data = json.loads(path.read_text()) if path.exists() else {"agents": {}, "messages": {}}
    if q["op"] in ("create", "notify"):
        previous = data["messages"].setdefault(q["message_id"], q)
        if previous != q:
            sys.exit("conflicting receipt")
        if q["op"] == "create":
            data["agents"][q["agent_id"]] = q["run_id"]
        path.write_text(json.dumps(data))
        drop = Path(q["db"] + ".drop")
        if drop.exists():
            drop.unlink()
            sys.exit("response lost")
    assert data["agents"][q["agent_id"]] == q["run_id"]
    reply = {"agent_id":q["agent_id"], "run_id":q["run_id"], "chat_url":"paseo://h/fixture/agent/"+q["agent_id"]}
    if q["op"] == "observe":
        output = {"run_id":q["subject_id"]}
        if q["mode"] == "batch":
            output.update(decision="accept",note="자료 대조")
        else:
            output.update(result="완성",evidence="산출물 확인",links=["/tmp/proof"])
        reply.update(status="idle",output=output)
    if Path(q["db"] + ".wrong-id").exists():
        reply["agent_id"]="unrelated"
    print(json.dumps(reply))
