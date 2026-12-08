"""Board model policy and revision-bound assignment decisions."""
import json
import os
import re
import subprocess
from pathlib import Path

from .cards import check_revision, text
from .db import BoardError, dump, now, require, uid

ASTRA = "codex/gpt-6.2-astra@"
SOL = "codex/gpt-6.2-sol@"
DEFAULTS = {
    "A.po": ASTRA + "xhigh", "A.worker": ASTRA + "high",
    "B.po": ASTRA + "high", "B.worker": SOL + "medium",
    "C.po": SOL + "high", "C.worker": SOL + "medium",
    "D.po": SOL + "medium", "D.worker": "codex/gpt-6-luna@max",
    "initial.po": ASTRA + "high",
}

SCHEMA = (
    """CREATE TABLE IF NOT EXISTS model_choices(task_id TEXT REFERENCES tasks ON DELETE CASCADE,
       purpose TEXT, selection TEXT NOT NULL, PRIMARY KEY(task_id,purpose))""",
    """CREATE TABLE IF NOT EXISTS model_messages(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       selection TEXT NOT NULL, prompt TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS po_assignments(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       assignment TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS model_waits(request_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks ON DELETE CASCADE,
       mode TEXT NOT NULL, expected_revision INTEGER, reviewer TEXT, context TEXT NOT NULL, planner_id TEXT REFERENCES runs ON DELETE CASCADE, job_id TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS model_replacements(request_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs ON DELETE CASCADE,
       message_id TEXT NOT NULL, intent TEXT NOT NULL, previous_request TEXT NOT NULL, selection TEXT NOT NULL, error TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS model_receipts(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       evidence TEXT NOT NULL)""",
)

def migrate_policy(s):
    s.db.execute("""CREATE TABLE IF NOT EXISTS board_model_policy(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
        cells TEXT NOT NULL, conflicts TEXT NOT NULL)""")
    if not s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_policy'"):
        return
    rows = s.rows("SELECT revision,cells FROM model_policy")
    if rows:
        previous = [json.loads(row["cells"]) for row in rows]
        cells, conflicts = {}, {}
        for cell, default in DEFAULTS.items():
            versions = []
            for policy_cells in previous:
                values = policy_cells.get(cell, [default])
                if values not in versions:
                    versions.append(values)
            if len(versions) == 1:
                cells[cell] = versions[0]
            else:
                cells[cell] = []
                conflicts[cell] = versions
        # Pending choices from the project-scoped policy must be made again.
        revision = max(row["revision"] for row in rows) + 1
        s.db.execute("INSERT INTO board_model_policy VALUES(1,?,?,?)",
                     (revision, dump(cells), dump(conflicts)))
    s.db.execute("DROP TABLE model_policy")


def policy(s):
    row = s.one("SELECT revision,cells,conflicts FROM board_model_policy WHERE singleton=1")
    if row:
        return {"revision": row["revision"], "cells": json.loads(row["cells"]),
                "conflicts": json.loads(row["conflicts"])}
    return {"revision": 1, "cells": {k: [v] for k, v in DEFAULTS.items()}, "conflicts": {}}


def project_policy(s, id):
    # Older planning conversations can still read the active policy.
    s.project(id)
    return policy(s)


def project_cwd(s, project):
    return project["cwd"] or str(s.path.parent / (s.path.name + ".workspaces") / project["id"])


def host_catalog(s, id=None, providers=None):
    from .worker import exchange
    cwd = str(s.path.parent)
    if id is not None:
        project = s.project(id)
        cwd = project_cwd(s, project)
        if not project["cwd"]:
            Path(cwd).mkdir(parents=True, exist_ok=True, mode=0o700)
    request = {"op": "catalog", "cwd": cwd, "run_id": id or "board", "agent_id": None}
    if providers:
        request["providers"] = providers
    try:
        data = exchange("paseo", request)["catalog"]
    except (OSError, ValueError, subprocess.SubprocessError, KeyError) as error:
        raise BoardError(f"호스트 모델 목록을 조회할 수 없습니다. 연결 후 다시 조회하세요. {error}") from error
    return {"cwd": cwd, **data}


def edit(s, cell, candidates, expected_revision):
    require(cell in DEFAULTS, "등급·역할을 확인하세요.")
    require(candidates and len(set(candidates)) == len(candidates) and all(
        re.fullmatch(r"[\w.-]+/[\w./:-]+@[\w.-]+", value) for value in candidates),
        "후보는 중복 없는 공급자/모델@effort 목록입니다. 첫 후보를 기본값으로 사용합니다.")
    require(cell != "initial.po" or len(candidates) == 1, "첫 판정 PO는 한 조합을 지정하세요.")
    providers = sorted({value.split("/", 1)[0] for value in candidates})
    catalog = host_catalog(s, providers=providers)
    for error in catalog["errors"]:
        raise BoardError(f'{error["provider"]} 모델 목록 조회 실패. 연결 후 다시 저장하세요. {error["message"]}')
    supported = {f'{m["provider"]}/{m["model"]}@{effort}' for m in catalog["models"] for effort in m["efforts"]}
    for value in candidates:
        require(value in supported, f"현재 호스트가 지원하지 않는 조합입니다. 목록에서 다시 선택하세요. {value}")
    with s.transaction():
        previous = policy(s)
        require(previous["revision"] == expected_revision, "모델 설정이 변경됐습니다. 다시 조회하세요.")
        if previous["cells"][cell] != candidates:
            previous["cells"][cell] = candidates
            previous["conflicts"].pop(cell, None)
            s.db.execute("""INSERT INTO board_model_policy VALUES(1,?,?,?) ON CONFLICT(singleton)
                            DO UPDATE SET revision=excluded.revision,cells=excluded.cells,conflicts=excluded.conflicts""",
                         (expected_revision + 1, dump(previous["cells"]), dump(previous["conflicts"])))
        return policy(s)


def cell_for(task, purpose, parent=None):
    grade = task["grade"]
    if not grade and purpose == "assignment":
        return "initial.po"
    require(grade, "등급을 판정할 담당 PO에게 기획을 배정하고 카드 등급을 저장하세요.")
    if purpose == "batchReview":
        require(parent and parent["grade"], "상위 카드의 등급 판정이 필요합니다.")
        grade = min(grade, parent["grade"])
    return grade + (".worker" if purpose == "worker" else ".po")


def candidates_for(settings, cell):
    candidates = settings["cells"][cell]
    require(candidates, f"{cell}의 이전 프로젝트 설정이 서로 다릅니다. 작업 보드 전역 설정에서 후보를 저장하세요.")
    return candidates


def decision(task, settings, cell, choice, selector, reason):
    candidates = candidates_for(settings, cell)
    require(choice in candidates, "작업 보드 전역 모델 설정의 허용 후보에서 선택하세요.")
    return {"cell": cell, "task_id": task["id"], "task_revision": task["revision"],
            "policy_revision": settings["revision"], "default": candidates[0], "selected": choice,
            "selector": text(selector, "선택자"), "reason": text(reason, "선택 이유"), "selected_at": now()}


def choose(s, task_id, purpose, choice, reason, expected_revision, policy_revision, *, actor=None):
    task = s.task(task_id)
    check_revision(task, expected_revision)
    settings = policy(s)
    require(settings["revision"] == policy_revision, "후보 설정 판본을 다시 확인하세요.")
    require(purpose in ("planning", "worker", "review", "batch", "batchReview"), "선택 목적을 확인하세요.")
    parent = s.task(task["parent_id"]) if task["parent_id"] else None
    cell = cell_for(task, purpose, parent)
    planner = planner_for(s, task, actor)
    selection = decision(task, settings, cell, choice, planner["chat_url"], reason)
    row = s.one("SELECT selection FROM model_choices WHERE task_id=? AND purpose=?", task_id, purpose)
    if row:
        old = json.loads(row["selection"])
        if all(old[k] == selection[k] for k in selection if k != "selected_at"):
            return old
    s.db.execute("INSERT OR REPLACE INTO model_choices VALUES(?,?,?)", (task_id, purpose, dump(selection)))
    from .workflow import advance, resume_selected
    resume_selected(s, planner["id"])
    if task["parent_id"] and task["owner"] == "batch" and task["status"] == "ready":
        advance(s, task["parent_id"])
    return selection


def planner_for(s, task, actor=None):
    row = s.one("""SELECT * FROM runs WHERE mode='plan' AND task_id IN (?,?) AND chat_url IS NOT NULL
                   AND (id=? OR agent_id=?) ORDER BY task_id=? DESC LIMIT 1""",
                task["id"], task["parent_id"], actor, os.environ.get("PASEO_AGENT_ID") if not actor else None, task["id"])
    require(row, "담당 PO의 연결된 기획 대화에서 선택하세요.", "forbidden")
    return row


def resolve(s, task, purpose, settings, parent=None, *, first=False, secretary=None):
    cell = cell_for(task, purpose, parent)
    candidates = candidates_for(settings, cell)
    if secretary:
        require(secretary.get("policy_revision", settings["revision"]) == settings["revision"],
                "모델 후보가 변경됐습니다. 전역 설정을 다시 조회하세요.")
        choice = secretary.get("choice")
        require(choice or len(candidates) == 1, "비서가 작업 내용에 맞는 PO 후보와 이유를 지정하세요.")
        return decision(task, settings, cell, choice or candidates[0], secretary["secretary_url"],
                        secretary.get("reason") or ("허용 후보가 하나입니다." if not choice else ""))
    row = s.one("SELECT selection FROM model_choices WHERE task_id=? AND purpose=?", task["id"], purpose)
    if row:
        saved = json.loads(row["selection"])
        if (saved["task_revision"], saved["policy_revision"], saved["cell"]) == (
                task["revision"], settings["revision"], cell):
            return saved
    require(first or len(candidates) == 1,
            f"{task['title']} · {cell}의 {purpose} 후보 선택이 필요합니다. 담당 PO에게 기획을 배정하세요.",
            "choice_required")
    return decision(task, settings, cell, candidates[0], "Workboard",
                    "단독 기획 첫 턴의 기본값입니다." if first else "허용 후보가 하나입니다.")


def queue_turn(s, subject, target, kind, selected, prompt):
    s.enqueue(subject["id"], target["id"], kind)
    job = s.one("SELECT id FROM jobs WHERE run_id=? AND kind=?", subject["id"], kind)
    s.db.execute("INSERT OR IGNORE INTO model_messages VALUES(?,?,?)", (job["id"], dump(selected), prompt))
    return job["id"]


def replace(s, id, job_id, request_id, choice, reason, expected_revision, policy_revision, *, actor=None):
    """Start a new delivery attempt only after the adapter refused before sending."""
    run = s.run(id)
    job = s.one("SELECT * FROM jobs WHERE id=? AND run_id=?", job_id, id)
    require(job, "대상 실행의 전달 기록을 확인하세요.")
    source = s.one("SELECT request FROM deliveries WHERE job_id=?", job_id)
    require(source, "고정된 전달 요청을 확인할 수 없습니다.")
    previous = json.loads(source["request"])
    old = previous["selection"]
    subject = s.task(old["task_id"])
    if job["kind"].startswith("assignment:"):
        selector = old["selector"]
        require(not actor and selector.rsplit("/", 1)[-1] == os.environ.get("PASEO_AGENT_ID"),
                "원래 배정한 비서 대화에서 다시 선택하세요.")
    elif job["kind"] == "launch" and run["mode"] == "plan":
        assignment = active_assignment(s, run)
        if assignment:
            selector = assignment["secretary_url"]
            require(not actor and selector.rsplit("/", 1)[1] == os.environ.get("PASEO_AGENT_ID"),
                    "원래 배정한 비서 대화에서 다시 선택하세요.")
        else:
            require(not actor, "단독 기획 첫 배정은 사용자 화면에서 복구하세요.")
            selector = "Workboard"
    elif not actor and old["selector"] == "Workboard":
        selector = "Workboard"
    else:
        selector = planner_for(s, subject, actor)["chat_url"]
    intent = dump([id, job_id, choice, reason, expected_revision, policy_revision, selector])
    saved = s.one("SELECT intent,selection FROM model_replacements WHERE request_id=?", request_id)
    if saved:
        require(saved["intent"] == intent, "다른 재배정에 사용한 요청 ID입니다.")
        return json.loads(saved["selection"])
    require(job["phase"] == "blocked", "호스트가 전송 전에 거절한 배정만 교체할 수 있습니다.")
    check_revision(subject, expected_revision)
    require(subject["revision"] == old["task_revision"], "카드 판본이 달라졌습니다. 배정 범위를 확인하세요.")
    settings = policy(s)
    require(settings["revision"] == policy_revision, "설정 판본을 다시 확인하세요.")
    if selector == "Workboard":
        require(choice == candidates_for(settings, old["cell"])[0], "단독 기획은 현재 기본값을 사용하세요.")
    selected = decision(subject, settings, old["cell"], choice, selector, reason)
    message_id = uid()
    s.db.execute("INSERT INTO model_replacements VALUES(?,?,?,?,?,?,?)",
                 (text(request_id, "재배정 요청 ID"), job_id, message_id, intent, source["request"], dump(selected), job["error"]))
    provider = choice.rsplit("@", 1)[0]
    request = dict(previous, selection=selected, message_id=message_id, provider=provider)
    if job["kind"] == "launch":
        s.db.execute("UPDATE runs SET provider=? WHERE id=?", (provider, id))
    if request["prompt"]:
        request["prompt"] = request["prompt"].replace("[Workboard " + previous["message_id"] + "]",
                                                       "[Workboard " + message_id + "]", 1)
    s.db.execute("UPDATE deliveries SET request=? WHERE job_id=?", (dump(request), job_id))
    s.db.execute("UPDATE jobs SET phase='send',next_at=0,attempts=0,error=NULL WHERE id=?", (job_id,))
    return selected


def active_assignment(s, run):
    row = s.one("""SELECT a.assignment FROM po_assignments a JOIN jobs j ON j.id=a.job_id
                   WHERE j.target_id=? AND j.phase IN ('done','proof') ORDER BY j.rowid DESC LIMIT 1""", run["id"])
    return json.loads(row["assignment"]) if row else run["snapshot"].get("assignment")


def assign_plan(s, task_id, request_id, expected_revision, secretary_url, instruction,
                choice=None, reason=None, po_chat_url=None, policy_revision=None):
    from .workflow import start
    require(re.fullmatch(r"paseo://h/[^/]+/agent/[\w-]+", secretary_url), "비서 대화 주소를 확인하세요.")
    require(secretary_url.rsplit("/", 1)[1] == os.environ.get("PASEO_AGENT_ID"), "현재 비서 대화 주소를 사용하세요.")
    args = {"secretary_url": secretary_url, "instruction": text(instruction, "배정 범위")}
    if choice or reason:
        require(policy_revision is not None, "선택에 사용한 설정 판본을 지정하세요.")
        args.update(choice=text(choice, "PO 조합"), reason=text(reason, "선택 이유"))
    if policy_revision is not None:
        args["policy_revision"] = policy_revision
    if po_chat_url:
        require(re.fullmatch(r"paseo://h/[^/]+/agent/[\w-]+", po_chat_url), "기존 PO 주소를 확인하세요.")
        args["po_chat_url"] = po_chat_url
    return start(s, task_id, "plan", request_id, expected_revision, assignment=args)


def continue_plan(s, id, expected_revision, *, actor=None):
    from .worker import launch_prompt
    from .workflow import snapshot
    run = s.run(id)
    task = s.task(run["task_id"])
    check_revision(task, expected_revision)
    require(planner_for(s, task, actor)["id"] == id, "담당 기획 실행이 아닙니다.")
    kind = "planning:" + str(expected_revision)
    existing = s.one("SELECT id FROM jobs WHERE run_id=? AND kind=?", id, kind)
    if existing:
        return existing
    snap = snapshot(s, task)
    selected = resolve(s, task, "planning", policy(s))
    snap.update(model_selection=selected, assignment=active_assignment(s, run))
    prompt = launch_prompt(dict(run, snapshot=snap))
    return {"id": queue_turn(s, run, run, kind, selected, prompt)}
