"""Deliver saved answers to their sessions. No external call holds a SQLite transaction."""
import fcntl
import json
import os
import selectors
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import decisions, sessions
from .db import BoardError, dump, now, require

ROOT = Path(__file__).resolve().parents[1]
COMMAND = ROOT / "workboard"


def _log(event, decision_id, **fields):
    details = " ".join(f"{k}={json.dumps(v, ensure_ascii=False)}" for k, v in fields.items() if v is not None)
    suffix = f" {details}" if details else ""
    print(f"{now()} worker.{event} id={decision_id}{suffix}", file=sys.stderr, flush=True)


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


def _validate_reply(reply, request):
    require(isinstance(reply, dict) and reply.get("agent_id") == request["agent_id"],
            "요청한 세션의 응답인지 확인할 수 없습니다.")
    return reply


def exchange(request):
    proc = subprocess.run(["node", str(ROOT / "runner/paseo.mjs")], input=dump(request),
                          text=True, capture_output=True, timeout=45)
    if proc.returncode:
        raise BoardError((proc.stderr or proc.stdout).strip()[-1200:] or f"Paseo 연결 종료 {proc.returncode}")
    try:
        reply = json.loads(proc.stdout)
    except ValueError as e:
        raise BoardError("Paseo 연결의 응답이 JSON이 아닙니다.") from e
    return _validate_reply(reply, request)


_default_exchange = exchange


class RunnerStream:
    """Reuses one Node/Paseo daemon connection across queued deliveries in a worker run."""

    def __init__(self):
        self.proc = None
        self.err_file = None
        self.seq = 0

    def _start(self):
        self.err_file = tempfile.TemporaryFile(mode="w+t", encoding="utf-8", errors="replace")
        self.proc = subprocess.Popen(
            ["node", str(ROOT / "runner/paseo.mjs"), "--stream"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self.err_file,
            text=True,
            bufsize=1,
        )

    def _read_stderr(self):
        if self.err_file is None:
            return ""
        try:
            self.err_file.seek(0)
            return self.err_file.read().strip()[-1200:]
        except OSError:
            return ""

    def close(self):
        proc, self.proc = self.proc, None
        err_file, self.err_file = self.err_file, None
        if proc is not None:
            for stream in (proc.stdin, proc.stdout):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
            try:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait(timeout=3)
            except (OSError, subprocess.SubprocessError):
                proc.kill()
                proc.wait()
        if err_file is not None:
            try:
                err_file.close()
            except OSError:
                pass

    def send(self, request, timeout=45):
        if self.proc is None or self.proc.poll() is not None:
            self.close()
            self._start()
        self.seq += 1
        req_id = self.seq
        proc = self.proc
        try:
            assert proc.stdin and proc.stdout
            proc.stdin.write(dump({"id": req_id, **request}) + "\n")
            proc.stdin.flush()
            sel = selectors.DefaultSelector()
            try:
                sel.register(proc.stdout, selectors.EVENT_READ)
                deadline = time.monotonic() + timeout
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not sel.select(remaining):
                        raise subprocess.TimeoutExpired(proc.args, timeout)
                    line = proc.stdout.readline()
                    if not line:
                        err = self._read_stderr()
                        rc = proc.wait()
                        raise BoardError(err or f"Paseo 연결 종료 {rc}")
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line)
                    except ValueError as e:
                        raise BoardError("Paseo 연결의 응답이 JSON이 아닙니다.") from e
                    if not isinstance(msg, dict):
                        raise BoardError("Paseo 연결의 응답 형식이 올바르지 않습니다.")
                    if msg.get("id") != req_id:
                        continue
                    if "error" in msg:
                        raise BoardError(str(msg["error"]))
                    return _validate_reply(msg.get("result"), request)
            finally:
                sel.close()
        except BaseException:
            self.close()
            raise


def deliver_decision(s, id, sender=None):
    decision = decisions.show(s, id)
    # Closed, finished or deleted after the worker picked it. A send already under way cannot be recalled.
    if decision["delivery"] != "queued" or decision["context"].get("closed"):
        _log("skip", id, task_id=decision["context"].get("task_id"), reason="closed_or_not_queued")
        return
    if decision["context"].get("superseded_by"):
        s.db.execute("UPDATE decisions SET delivery='failed',delivery_error='새 결정 요청으로 교체됨' WHERE id=?", (id,))
        _log("skip", id, task_id=decision["context"].get("task_id"), reason="superseded")
        return
    request = decisions.request_for(decision)
    hold = sessions.held(s, decision["context"]["task_id"])
    if hold:
        reason = f"({hold['reason']})" if hold["reason"] else ""
        request["prompt"] += f"\n사용자가 보류한 카드입니다{reason}. 답변만 기록하고 사용자가 재개할 때까지 작업을 진행하지 마세요."
    send = sender or exchange
    _log("sending", id, task_id=decision["context"].get("task_id"), chat_url=request["chat_url"])
    try:
        reply = send(request)
        require(reply.get("chat_url") == request["chat_url"] and reply.get("delivered") is True,
                "세션에 전달됐는지 확인하지 못했습니다.")
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        err = str(e)[:1500]
        s.db.execute("""UPDATE decisions SET delivery='failed',delivery_error=?
                        WHERE id=? AND po_chat_url=? AND delivery='queued'""", (err, id, request["chat_url"]))
        _log("failed", id, task_id=decision["context"].get("task_id"), chat_url=request["chat_url"], error=err[:300])
        return
    # A handoff during this send readdresses the answer, which then stays queued for the new session.
    # Finishing the card during this send cancels it.
    with s.transaction():
        sent = s.db.execute("""UPDATE decisions SET delivery='delivered',delivered_at=?
                               WHERE id=? AND po_chat_url=? AND delivery='queued'""", (now(), id, request["chat_url"])).rowcount
        if sent:
            _log("delivered", id, task_id=decision["context"].get("task_id"), chat_url=request["chat_url"])
        else:
            # Closed while sending: it stays closed, but the record shows the session got it.
            s.db.execute("""UPDATE decisions SET delivered_at=? WHERE id=? AND delivered_at IS NULL
                            AND json_extract(context,'$.closed') IS NOT NULL""", (now(), id))
            _log("stale_after_send", id, task_id=decision["context"].get("task_id"), chat_url=request["chat_url"])


def work(s, fd=None):
    fd = lock_worker(s) if fd is None else fd
    if fd is None:
        return
    stream = RunnerStream() if exchange is _default_exchange else None
    try:
        while True:
            with s.transaction():
                queued = s.one("SELECT id FROM decisions WHERE delivery='queued' ORDER BY rowid LIMIT 1")
                if not queued:
                    # Serialize idle exit with writers committing new answers.
                    os.close(fd)
                    fd = None
                    return
            deliver_decision(s, queued["id"], sender=stream.send if stream else None)
    finally:
        if stream is not None:
            stream.close()
        if fd is not None:
            os.close(fd)
