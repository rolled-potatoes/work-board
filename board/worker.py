"""Deliver saved answers to their sessions. No external call holds a SQLite transaction."""
import fcntl
import json
import os
import subprocess
import sys
from pathlib import Path

from . import decisions, sessions
from .db import BoardError, dump, now, require

ROOT = Path(__file__).resolve().parents[1]
COMMAND = ROOT / "workboard"


def pending(s):
    return bool(s.one("SELECT 1 FROM decisions WHERE delivery='queued' LIMIT 1"))


def lock_worker(s):
    fd = os.open(str(s.path) + ".worker.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def wake_worker(s):
    if not pending(s):
        return
    fd = lock_worker(s)
    if fd is None:
        return
    try:
        env = {**os.environ, "WORKBOARD_DB": str(s.path)}
        with open(str(s.path) + ".worker.log", "ab", buffering=0) as log:
            subprocess.Popen([sys.executable, str(COMMAND), "worker", "--lock-fd", str(fd)],
                             stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=env,
                             pass_fds=(fd,), start_new_session=True, cwd=ROOT)
    finally:
        os.close(fd)


def exchange(request):
    proc = subprocess.run(["node", str(ROOT / "runner/paseo.mjs")], input=dump(request),
                          text=True, capture_output=True, timeout=45)
    if proc.returncode:
        raise BoardError((proc.stderr or proc.stdout).strip()[-1200:] or f"Paseo 연결 종료 {proc.returncode}")
    try:
        reply = json.loads(proc.stdout)
    except ValueError as e:
        raise BoardError("Paseo 연결의 응답이 JSON이 아닙니다.") from e
    require(isinstance(reply, dict) and reply.get("agent_id") == request["agent_id"],
            "요청한 세션의 응답인지 확인할 수 없습니다.")
    return reply


def deliver_decision(s, id):
    decision = decisions.show(s, id)
    # Closed, finished or deleted after the worker picked it. A send already under way cannot be recalled.
    if decision["delivery"] != "queued" or decision["context"].get("closed"):
        return
    if decision["context"].get("superseded_by"):
        s.db.execute("UPDATE decisions SET delivery='failed',delivery_error='새 결정 요청으로 교체됨' WHERE id=?", (id,))
        return
    request = decisions.request_for(decision)
    hold = sessions.held(s, decision["context"]["task_id"])
    if hold:
        reason = f"({hold['reason']})" if hold["reason"] else ""
        request["prompt"] += f"\n사용자가 보류한 카드입니다{reason}. 답변만 기록하고 사용자가 재개할 때까지 작업을 진행하지 마세요."
    try:
        reply = exchange(request)
        require(reply.get("chat_url") == request["chat_url"] and reply.get("delivered") is True,
                "세션에 전달됐는지 확인하지 못했습니다.")
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        s.db.execute("""UPDATE decisions SET delivery='failed',delivery_error=?
                        WHERE id=? AND po_chat_url=? AND delivery='queued'""", (str(e)[:1500], id, request["chat_url"]))
        return
    # A handoff during this send readdresses the answer, which then stays queued for the new session.
    # Finishing the card during this send cancels it.
    with s.transaction():
        sent = s.db.execute("""UPDATE decisions SET delivery='delivered',delivered_at=?
                               WHERE id=? AND po_chat_url=? AND delivery='queued'""", (now(), id, request["chat_url"])).rowcount
        if not sent:
            # Closed while sending: it stays closed, but the record shows the session got it.
            s.db.execute("""UPDATE decisions SET delivered_at=? WHERE id=? AND delivered_at IS NULL
                            AND json_extract(context,'$.closed') IS NOT NULL""", (now(), id))


def work(s, fd=None):
    fd = lock_worker(s) if fd is None else fd
    if fd is None:
        return
    try:
        while True:
            with s.transaction():
                queued = s.one("SELECT id FROM decisions WHERE delivery='queued' ORDER BY rowid LIMIT 1")
                if not queued:
                    # Serialize idle exit with writers committing new answers.
                    os.close(fd)
                    fd = None
                    return
            deliver_decision(s, queued["id"])
    finally:
        if fd is not None:
            os.close(fd)
