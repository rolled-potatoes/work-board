"""Recoverable local outbox. No external call holds a SQLite transaction."""
import concurrent.futures
import fcntl
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
import uuid
from pathlib import Path

from . import decisions, workflow
from .db import BoardError, Store, dump, now, require

ROOT = Path(__file__).resolve().parents[1]
COMMAND = ROOT / "workboard"
POLL_SECONDS = 4


# An archived project still collects responses to work already sent.
ELIGIBLE_JOBS = """FROM jobs j JOIN runs t ON t.id=j.target_id
                   JOIN tasks card ON card.id=t.task_id JOIN projects p ON p.id=card.project_id
                   WHERE j.phase NOT IN ('done','blocked','mismatch') AND (p.archived_at IS NULL OR j.phase='observe' OR j.kind='reconnect')"""


# Turns in one chat go in order. A turn queued behind a refused or mismatched turn
# waits until run replaceModel resends that turn, and that command wakes the worker.
STALLED = """EXISTS (SELECT 1 FROM model_messages own WHERE own.job_id=j.id) AND EXISTS (
                 SELECT 1 FROM jobs earlier JOIN model_messages m ON m.job_id=earlier.id
                 WHERE earlier.target_id=j.target_id AND earlier.phase IN ('blocked','mismatch')
                 AND earlier.rowid<j.rowid)"""


def pending(s):
    from . import auto_cleanup
    return bool(s.one("SELECT 1 " + ELIGIBLE_JOBS + " AND NOT (" + STALLED + ") LIMIT 1") or
                s.one("SELECT 1 FROM decisions WHERE delivery='queued' LIMIT 1") or auto_cleanup.pending(s))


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
        env.pop("WORKBOARD_RUN_ID", None)
        with open(str(s.path) + ".worker.log", "ab", buffering=0) as log:
            subprocess.Popen([sys.executable, str(COMMAND), "worker", "--lock-fd", str(fd)],
                             stdin=subprocess.DEVNULL, stdout=log, stderr=log, env=env,
                             pass_fds=(fd,), start_new_session=True, cwd=ROOT)
    finally:
        os.close(fd)


FOLDER_INSTRUCTION = ("cwd는 프로젝트 지침·스킬·스펙을 확인할 시작 폴더입니다. "
                      "project.work_paths에 등록된 작업 폴더 중 카드의 결과에 필요한 곳을 모두 사용하세요.\n")


def launch_prompt(run):
    snap = FOLDER_INSTRUCTION + dump(run["snapshot"])
    if run["mode"] == "plan":
        saved = run["snapshot"]
        role = ("현재 역할은 워크보드 PO, 역할: 기획입니다. ~/.agents/references/workboard/common.md, "
                "~/.agents/references/workboard/po.md, ~/.agents/skills/workboard-dispatch/SKILL.md, "
                "~/.agents/references/planning/{role,persistence,files}.md를 읽으세요. ")
        assignment = saved.get("assignment")
        if saved.get("selection_turn"):
            return (role + f"카드 {run['task_id']}, 기획 실행 {run['id']}. "
                    "등급이 없으면 주된 결과에 따라 A/B/C/D를 판정하고 근거를 decisions에 한 문장 추가해 "
                    "task_edit로 저장하세요. board_modelPolicy에서 해당 등급의 PO 후보를 확인하세요. "
                    "복수면 task_chooseModel(purpose=planning)로 조합과 이유를 저장하세요. "
                    "현재 판본으로 run_continuePlan을 호출하고 이 턴을 마치세요. 본기획은 다음 턴에서 진행합니다.\n" + snap)
        if assignment:
            return (role + f"카드 {run['task_id']}, 기획 실행 {run['id']}. 비서 {assignment['secretary_url']}의 배정입니다. "
                    + assignment["instruction"] + " 사용자 승인 후 승인된 작업만 배정하고 비서에게 회신하세요.\n" + snap)
        return (f"현재 역할은 워크보드 PO입니다. 이번 배정은 카드 기획이며, 사용자가 착수를 승인하면 승인 범위의 작업 배정과 검수까지 맡습니다. ~/.agents/references/workboard/common.md와 ~/.agents/references/workboard/po.md를 먼저 읽으세요. 카드 {run['task_id']}, 실행 {run['id']}. "
                "역할: 기획. ~/.agents/references/planning/role.md, ~/.agents/references/planning/persistence.md, "
                "~/.agents/references/planning/files.md를 모두 읽으세요. 근거·범위·인수조건·미결정을 planning/brief.md에, "
                "사용자 제안·확정한 제약·PO 권고와 이유를 decisions.md에 기록하고 session.md에서 연결하세요. "
                "필요한 판단은 비서가 있으면 비서를 통해, 단독 plan이면 이 대화에서 사용자에게 물으세요. "
                "카드가 기록 원본입니다. 연결한 workboard MCP의 task_show로 현재 판본을 읽고, "
                "명시적으로 합의한 왜·무엇·명세·결정과 이유·지시·인수조건을 task_edit로 저장하세요. "
                "전체 카드의 완료 기준은 completion_kind에 development(브랜치 반영) 또는 result(결과 확인)로 명시하세요. "
                "전체 검수 수락 후 run_requestCompletion으로 검수 실행·판본·반영 대상을 내 결정에 제시하세요. "
                "합의한 카드의 주된 결과를 읽고 작업 등급 하나를 판정하세요. "
                "A는 구조·책임 경계를 결정하는 일, B는 구조가 정해져 있고 업무·기술 설계가 필요한 일, "
                "C는 수정 범위나 완료 조건이 정해진 간단한 구현·수정, D는 단순 리서치·자료 정리·요약입니다. "
                "무엇을 완료해야 하는지를 근거로 판정하고 사용자에게 근거를 한 문장으로 설명하세요. "
                "현재 판본의 expected_revision과 grade를 task_edit에 보내고 task_show로 저장값을 확인하세요. "
                "분할은 task_create(parent_id)와 task_depend를 사용하세요.\n"
                "수정 중에는 등록을 유예하세요. 검토 준비가 되면 카드·저장 판본·근거·범위·인수조건·미결정과 초안 링크를 제시하세요. "
                "같은 판본의 착수 검토는 답변 여부와 관계없이 재사용하세요. run_show에서 자신의 실행 ID와 "
                "생성 응답 후 저장된 chat_url을 확인하세요. 비어 있으면 재조회하고 계속 없으면 등록 대기로 인계하세요. "
                "연결된 decision_register에 자신의 run_id와 이 주소(po_chat_url)를 사용하세요. "
                "request_id는 planning-review:<카드 ID>:r<검토 판본>으로 고정하고 같은 인자로 재시도하세요. "
                "question은 ‘[기획 검토] 업무명 · 판본 N — 착수할까요?’, impact는 핵심 변경과 영향의 요약, "
                "options는 착수 승인·수정 요청·보류, recommendation은 권고와 이유입니다. "
                "여러 줄 detail에 사례와 지금 결정할 이유, 현행과 제안, 적용 범위와 예외를 적으세요. "
                "착수 승인은 승인 범위 배정, 수정 요청은 검토본 수정 후 재검토, 보류는 재개까지 대기처럼 "
                "각 선택 이후 실제로 이어질 일을 options 순서로 적으세요. "
                "반환된 id, context.task_id, context.task_revision, po_chat_url과 답변을 대조하세요. "
                "최신 질문 한 건의 목록 확인은 기존 ‘내 결정’ 화면 또는 비서를 이용하세요. "
                "판본 불일치나 키 충돌은 검토 대기로 남기세요. 등록한 결정 ID를 검토본과 함께 안내하세요. "
                "답변이 오면 원래 카드·판본·유효한 decision_id를 대조하고 승인 범위나 수정·보류 결과를 한 번 기록하세요. "
                "착수 승인 전에는 실행을 시작하지 마세요. ‘착수 승인’ 선택이 오면 승인 범위의 작업을 run_start(delegate 또는 batch)로 배정하고, "
                "작업자 결과를 인수조건별로 검수해 run_review로 기록한 뒤 run_requestCompletion으로 내 결정에 완료를 보고하세요.\n" + snap)
    return (f"현재 역할은 워크보드 작업자입니다. ~/.agents/references/workboard/common.md와 ~/.agents/references/workboard/worker.md를 먼저 읽으세요. 카드 {run['task_id']}, 실행 {run['id']}의 담당자입니다. 아래 고정 판본과 검증된 선행 결과로 "
            "지시를 직접 수행하고 인수조건을 확인하세요. 다른 담당자의 변경을 보존하세요. "
            "최종 JSON을 워커가 자동으로 제출합니다. MCP run_submit 또는 CLI run submit을 추가 호출하지 마세요. "
            "개발 결과에는 저장소·출발 및 대상 브랜치·검수 커밋·주요 변경과 검증 결과를 포함하세요. "
            "최종 응답은 run_id, result(결과 문자열), evidence(실제로 확인한 근거를 담은 문자열 하나, "
            "조건별 항목은 줄바꿈으로 구분), links(자료·파일 경로나 URL 문자열 배열) 필드만 가진 JSON 하나이며 "
            "앞뒤에 설명 문장을 붙이지 않습니다. 수행하지 못한 부분은 명시하세요.\n" + snap)


def review_prompt(run):
    return (f"현재 역할은 워크보드 PO이며 이번 배정은 일괄 검증입니다. ~/.agents/references/workboard/common.md와 ~/.agents/references/workboard/po.md를 먼저 읽으세요. 하위 실행 {run['id']}의 결과를 독립 검증하세요. "
            "인수조건과 실제 근거를 확인하고, 부족하면 수정 지시와 함께 반려하세요. "
            "자신이 맡긴 이 실행만 검증하며 전체 완료는 사용자에게 남깁니다. "
            "워커가 최종 JSON의 판정을 자동 기록합니다. MCP run_review 또는 CLI run review를 추가 호출하지 마세요. "
            "최종 응답은 run_id(하위 실행 ID), decision(accept 또는 reject), note(검증 근거 또는 반려 사유)의 JSON입니다.\n"
            + FOLDER_INSTRUCTION + dump({k: run[k] for k in ("id", "snapshot", "result", "evidence", "links")}))


def request_for(s, job):
    run, target = s.run(job["run_id"]), s.run(job["target_id"])
    snap = target["snapshot"]
    message = s.one("SELECT selection,prompt FROM model_messages WHERE job_id=?", job["id"])
    op = "notify" if message else {"launch": "create", "verify": "notify", "reconnect": "lookup"}[job["kind"]]
    if job["phase"] in ("observe", "proof"):
        op = "observe" if job["phase"] == "observe" else "proof"
    prompt = None
    if op == "create" and target["mode"] != "batch":
        prompt = launch_prompt(target)
    elif op == "notify":
        prompt = message["prompt"] if message else review_prompt(run)
    placement = {"executor_home": snap["executor_home"]} if snap.get("executor_home") else {}
    if op == "create" and target["executor"] == "paseo":
        if target["mode"] == "batch":
            placement["workspace_title"] = snap["task"]["title"]
        elif target["batch_id"]:
            placement["batch_id"] = target["batch_id"]
    if message:
        selection = json.loads(message["selection"])
    elif job["kind"] == "verify":
        selection = run["snapshot"].get("review_selection")
    else:
        selection = snap.get("model_selection")
    replacement = s.one("SELECT message_id,selection FROM model_replacements WHERE job_id=? ORDER BY rowid DESC LIMIT 1", job["id"])
    message_id = replacement["message_id"] if replacement else job["id"]
    if replacement:
        selection = json.loads(replacement["selection"])
    if selection:
        placement["selection"] = selection
        if prompt:
            prompt = f"[Workboard {message_id}]\n" + prompt
    reuse = (snap.get("assignment") or {}).get("po_chat_url")
    if reuse:
        placement["existing_chat"] = reuse
    agent_id = target["agent_id"] or (reuse.rsplit("/", 1)[1] if reuse else target["id"])
    return {**placement, "op": op, "run_id": target["id"], "subject_id": run["id"], "message_id": message_id,
            "mode": target["mode"], "use_mcp": target["mode"] == "plan", "agent_id": agent_id,
            "title": f"{snap['task']['title']} · " + {"batch": "일괄 검증", "plan": "기획", "delegate": "실행"}[target["mode"]],
            "cwd": snap["cwd"], "work_paths": snap["project"].get("work_paths", []),
            "provider": target["provider"], "prompt": prompt,
            "command": str(COMMAND), "db": str(s.path)}


MAX_CORRECTIONS = 2
REMINDERS = """CREATE TABLE IF NOT EXISTS result_reminders (
    job_id TEXT NOT NULL REFERENCES jobs, seq INTEGER NOT NULL, target_run TEXT NOT NULL REFERENCES runs,
    kind TEXT NOT NULL, problem TEXT NOT NULL, digest TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY(job_id, seq))"""


def result_format(mode):
    if mode == "batch":
        return "run_id, decision(accept 또는 reject), note(문자열)"
    return "run_id, result(문자열), evidence(문자열 하나, 여러 항목은 줄바꿈으로 구분), links(문자열 배열)"


def format_problem(s, job, run, problem, digest):
    """Ask the chat that wrote an invalid final to resend it, then tell the PO once."""
    s.db.execute(REMINDERS)
    message = f"작업자 최종 응답의 형식이 맞지 않아 결과를 수집하지 못했습니다: {problem}"
    require(isinstance(digest, str) and digest, message)
    rows = s.rows("SELECT kind,digest FROM result_reminders WHERE job_id=? ORDER BY seq", job["id"])
    # The same final was already handled. Wait for the chat's next final.
    require(all(r["digest"] != digest for r in rows), message)
    corrections = sum(r["kind"] == "correct" for r in rows)
    if corrections < MAX_CORRECTIONS:
        kind, target = "correct", job["target_id"]
    else:
        po = None
        if job["kind"] == "launch" and run["mode"] == "delegate" and not any(r["kind"] == "escalate" for r in rows):
            task = s.task(run["task_id"])
            po = s.one("""SELECT id FROM runs WHERE mode='plan' AND task_id IN (?,?) AND chat_url IS NOT NULL
                          ORDER BY task_id=? DESC LIMIT 1""", task["id"], task["parent_id"], task["id"])
        require(po, message)
        kind, target = "escalate", po["id"]
    s.db.execute("INSERT INTO result_reminders VALUES(?,?,?,?,?,?,?)",
                 (job["id"], len(rows) + 1, target, kind, problem, digest, now()))
    return kind


def remind_request(s, job):
    reminder = s.one("SELECT * FROM result_reminders WHERE job_id=? ORDER BY seq DESC LIMIT 1", job["id"])
    run, source, target = s.run(job["run_id"]), s.run(job["target_id"]), s.run(reminder["target_run"])
    require(target["agent_id"] and target["chat_url"], "알림을 보낼 대화를 확인할 수 없습니다.")
    if reminder["kind"] == "correct":
        prompt = (f"[Workboard 결과 형식 확인 · 실행 {run['id']}] 직전 최종 응답을 결과로 수집하지 못했습니다. "
                  f"이유: {reminder['problem']} 작업을 다시 하지 말고, 직전 최종 결과와 같은 내용을 "
                  f"{result_format(source['mode'])} 필드만 가진 JSON 하나로 다시 응답하세요. "
                  "앞뒤에 설명 문장을 붙이지 말고, run_submit은 호출하지 마세요.")
    else:
        prompt = (f"[Workboard 결과 수집 실패 · 카드 {run['task_id']} · 실행 {run['id']}] "
                  f"작업자 대화 {source['chat_url']}의 최종 응답이 {MAX_CORRECTIONS}회 재요청 후에도 형식 오류로 "
                  f"수집되지 않았습니다. 이유: {reminder['problem']} 작업자에게 진행 중 메시지로 "
                  f"{result_format(source['mode'])} 필드만 가진 JSON 하나로 다시 응답하게 하세요. "
                  "보드는 그 대화의 다음 최종 응답을 계속 수집합니다. 작업자 결과의 대리 제출은 할 수 없습니다.")
    request = {"op": "remind", "run_id": target["id"], "agent_id": target["agent_id"], "chat_url": target["chat_url"],
               "message_id": str(uuid.uuid5(uuid.NAMESPACE_URL, f"workboard:{job['id']}:remind:{reminder['seq']}")),
               "prompt": prompt, "command": str(COMMAND), "db": str(s.path)}
    home = target["snapshot"].get("executor_home")
    return dict(request, executor_home=home) if home else request


def exchange_for_chat(s, executor, request):
    if request["op"] not in ("notify", "decision", "remind") and not request.get("existing_chat"):
        return exchange(executor, request)
    # Two board runs may target the same existing PO agent. Serialize the
    # catalog check, both setting changes, readback and send for that agent.
    key = hashlib.sha256(request["agent_id"].encode()).hexdigest()
    with open(str(s.path) + ".chat-" + key + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return exchange(executor, request)


def exchange(executor, request):
    args = ["node", str(ROOT / "runner/paseo.mjs")] if executor == "paseo" else [executor]
    proc = subprocess.run(args, input=dump(request), text=True, capture_output=True, timeout=45)
    if proc.returncode:
        raise BoardError((proc.stderr or proc.stdout).strip()[-1200:] or f"실행기 종료 {proc.returncode}")
    try:
        reply = json.loads(proc.stdout)
    except ValueError as e:
        raise BoardError("실행기의 응답이 JSON이 아닙니다.") from e
    require(isinstance(reply, dict) and reply.get("agent_id") == request["agent_id"]
            and reply.get("run_id") == request["run_id"], "실제 에이전트와 실행 ID 연결을 확인할 수 없습니다.")
    return reply


def apply_reply(s, job, reply):
    run = s.run(job["run_id"])
    proof = reply.get("model_evidence")
    # Probe the delivered message without sending it again. Keep the first
    # session observation until turn-specific evidence becomes available.
    if proof and (job["phase"] != "proof" or proof["level"] == "turn"):
        s.db.execute("INSERT OR REPLACE INTO model_receipts VALUES(?,?)",
                     (job["id"], dump(reply["model_evidence"])))
    if proof and proof["level"] == "turn" and proof["confirmed"] != proof["requested"]:
        return "mismatch"
    needs_proof = proof and proof["level"] != "turn"
    if job["phase"] == "proof":
        return "proof" if needs_proof and job["attempts"] < 12 else "done"
    if s.one("SELECT 1 FROM model_messages WHERE job_id=?", job["id"]):
        return "proof" if needs_proof else "done"
    if job["kind"] == "reconnect":
        require(reply.get("chat_url") == run["chat_url"], "기존 실행에 연결된 대화 주소가 다릅니다.")
        return "done"
    if job["kind"] == "verify" and run["state"] != "review":
        return "done"
    if job["phase"] == "send":
        if job["kind"] == "launch":
            url = reply.get("chat_url")
            require(isinstance(url, str) and url, "대화 주소를 확인하지 못했습니다.")
            s.db.execute("""UPDATE runs SET agent_id=?,chat_url=?,
                            state=CASE WHEN state='queued' THEN 'working' ELSE state END WHERE id=?""",
                         (reply["agent_id"], url, run["id"]))
            if run["mode"] != "delegate" or run["state"] not in ("queued", "working"):
                return "proof" if needs_proof and run["mode"] == "plan" else "done"
        return "observe"
    if job["kind"] == "launch" and run["state"] not in ("queued", "working"):
        return "done"
    if reply.get("status") in ("running", "timeout"):
        return "observe"
    require(reply.get("status") == "idle", reply.get("error") or "담당 대화에서 실행기 상태와 권한을 확인하세요.")
    output = reply.get("output")
    if not output and reply.get("output_problem"):
        return format_problem(s, job, run, reply["output_problem"], reply.get("output_digest"))
    require(isinstance(output, dict) and output.get("run_id") == run["id"],
            "이 실행 ID의 결과를 기다립니다. 담당 대화에서 결과 형식을 확인하세요.")
    if job["kind"] == "verify":
        workflow.review(s, run["id"], output.get("decision"), output.get("note"), actor=job["target_id"])
    else:
        workflow.submit(s, run["id"], output.get("result"), output.get("evidence"),
                        output.get("links"), actor=run["id"])
    return "done"


def eligible(s, job):
    return s.one("SELECT 1 " + ELIGIBLE_JOBS + " AND j.id=? AND j.phase=?", job["id"], job["phase"])


def still_pending(s, job):
    return s.one("SELECT 1 FROM jobs WHERE id=? AND phase=? AND phase!='done'", job["id"], job["phase"]) is not None


def deliver(path, job):
    with Store(path) as s:
        try:
            with s.transaction(write=False):
                if not eligible(s, job):
                    return
                target = s.run(job["target_id"])
                remind = job["phase"] in ("correct", "escalate")
                request = remind_request(s, job) if remind else request_for(s, job)
                snap = target["snapshot"]
            directory = Path(snap["cwd"])
            if not snap["project"]["cwd"]:
                directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            require(directory.is_dir(), "실행에 고정된 프로젝트 경로를 사용할 수 없습니다.")
            if request["op"] == "create" and target["executor"] == "paseo" and "/" not in request["provider"]:
                resolved = exchange("paseo", dict(request, op="resolve"))["provider"]
                require(isinstance(resolved, str) and "/" in resolved, "실행기 기본 모델을 확인하지 못했습니다.")
                with s.transaction():
                    s.db.execute("UPDATE runs SET provider=? WHERE id=?", (resolved, target["id"]))
                request["provider"] = resolved
            if request["op"] in ("create", "notify"):
                with s.transaction():
                    if not eligible(s, job):
                        return
                    s.db.execute("""CREATE TABLE IF NOT EXISTS deliveries (
                                    job_id TEXT PRIMARY KEY REFERENCES jobs, request TEXT NOT NULL)""")
                    s.db.execute("INSERT OR IGNORE INTO deliveries VALUES(?,?)", (job["id"], dump(request)))
                    request = json.loads(s.one("SELECT request FROM deliveries WHERE job_id=?", job["id"])["request"])
            reply = exchange_for_chat(s, target["executor"], request)
            with s.transaction():
                if not still_pending(s, job):
                    return
                if reply.get("refused"):
                    s.db.execute("UPDATE jobs SET phase='blocked',error=? WHERE id=?", (reply["refused"], job["id"]))
                    return
                if remind:
                    require(reply.get("delivered") is True, "알림 전달 확인을 받지 못했습니다.")
                    phase = "observe"
                    error = ("작업자 최종 응답의 형식 오류로 " +
                             ("작업자에게 다시 요청했습니다." if job["phase"] == "correct" else "담당 PO에게 알렸습니다."))
                else:
                    phase = apply_reply(s, job, reply)
                    error = "실제 턴의 모델·effort가 배정과 다릅니다. 결과 반영을 보류합니다." if phase == "mismatch" else None
                s.db.execute("UPDATE jobs SET phase=?,error=?,attempts=?,next_at=? WHERE id=?",
                             (phase, error, job["attempts"] + 1 if phase == "proof" else 0, time.time() + POLL_SECONDS, job["id"]))
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error, subprocess.SubprocessError) as e:
            delay = min(60, 2 ** min(job["attempts"] + 1, 6))
            with s.transaction():
                s.db.execute("UPDATE jobs SET error=?,attempts=attempts+1,next_at=? WHERE id=? AND phase!='done'",
                             (str(e)[:1500], time.time() + delay, job["id"]))
                # A reminder that cannot be delivered must not stop result collection.
                s.db.execute("""UPDATE jobs SET phase='observe',attempts=0 WHERE id=? AND phase IN ('correct','escalate')
                                AND attempts>=5""", (job["id"],))


def deliver_decision(s, id):
    decision = decisions.show(s, id)
    if decision["context"].get("superseded_by"):
        s.db.execute("UPDATE decisions SET delivery='failed',delivery_error='새 결정 요청으로 교체됨' WHERE id=?", (id,))
        return
    request = decisions.request_for(decision)
    from .sessions import held
    hold = decision["context"].get("main_session") and held(s, decision["context"]["task_id"])
    if hold:
        reason = f"({hold['reason']})" if hold["reason"] else ""
        request["prompt"] += f"\n사용자가 보류한 카드입니다{reason}. 답변만 기록하고 사용자가 재개할 때까지 작업을 진행하지 마세요."
    owner = s.one("SELECT json_extract(snapshot,'$.executor_home') AS home FROM runs WHERE chat_url=? LIMIT 1",
                  decision["po_chat_url"])
    if owner and owner["home"]:
        request["executor_home"] = owner["home"]
    try:
        reply = exchange_for_chat(s, "paseo", request)
        require(reply.get("chat_url") == request["chat_url"] and reply.get("delivered") is True,
                "기존 PO 대화의 전달 확인을 받지 못했습니다.")
    except (OSError, ValueError, subprocess.SubprocessError) as e:
        s.db.execute("UPDATE decisions SET delivery='failed',delivery_error=? WHERE id=? AND po_chat_url=? AND delivery='queued'",
                     (str(e)[:1500], id, request["chat_url"]))
        return
    # A handoff during this send readdresses the answer, which then stays queued for the new session.
    # Finishing the card during this send cancels it.
    s.db.execute("UPDATE decisions SET delivery='delivered',delivered_at=? WHERE id=? AND po_chat_url=? AND delivery='queued'",
                 (now(), id, request["chat_url"]))


def due_jobs(s):
    # One review turn at a time in each coordinator chat. Other chats are independent.
    return s.rows("SELECT j.* " + ELIGIBLE_JOBS + """ AND j.next_at<=?
                     AND (j.kind!='launch' OR j.phase!='send' OR t.executor!='paseo' OR t.batch_id IS NULL
                          OR EXISTS (SELECT 1 FROM runs batch WHERE batch.id=t.batch_id AND batch.agent_id IS NOT NULL))
                     AND (NOT EXISTS (SELECT 1 FROM model_messages WHERE job_id=j.id)
                          OR (t.agent_id IS NOT NULL AND NOT EXISTS (
                             SELECT 1 FROM jobs earlier JOIN model_messages m ON m.job_id=earlier.id
                             WHERE earlier.target_id=j.target_id AND earlier.phase!='done' AND earlier.rowid<j.rowid)))
                     AND (j.kind!='verify' OR (t.agent_id IS NOT NULL AND NOT EXISTS (
                         SELECT 1 FROM jobs earlier WHERE earlier.target_id=j.target_id
                         AND earlier.kind='verify' AND earlier.phase!='done' AND earlier.rowid<j.rowid)))
                     ORDER BY j.next_at,j.rowid LIMIT 8""", time.time())


def work(s, fd=None):
    from . import auto_cleanup
    fd = lock_worker(s) if fd is None else fd
    if fd is None:
        return
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            while True:
                with s.transaction():
                    # Also settle receipts from clients that committed before this worker restarted.
                    s.db.execute("""UPDATE jobs SET phase='done',error=NULL WHERE kind='verify' AND phase!='done'
                                    AND run_id IN (SELECT id FROM runs WHERE state IN ('accepted','rejected'))""")
                    if not pending(s):
                        # Serialize idle exit with writers committing new deliveries.
                        os.close(fd)
                        fd = None
                        return
                    jobs = due_jobs(s)
                    queued = s.one("SELECT id FROM decisions WHERE delivery='queued' ORDER BY rowid LIMIT 1")
                if queued:
                    deliver_decision(s, queued["id"])
                if jobs:
                    list(pool.map(lambda j: deliver(s.path, j), jobs))
                cleaned = auto_cleanup.deliver_due(s)
                if not jobs and not queued and not cleaned:
                    time.sleep(1)
    finally:
        if fd is not None:
            os.close(fd)
