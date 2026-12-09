"""Durable, resource-by-resource cleanup after final completion."""
import json
import os
import re
import subprocess
import time
from pathlib import Path

from . import cleanup, integration
from .db import BoardError, dump, require, uid

SCHEMA = """CREATE TABLE IF NOT EXISTS cleanup_resources (
    id TEXT PRIMARY KEY, completion_run TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
    task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
    kind TEXT NOT NULL, resource TEXT NOT NULL, snapshot TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    next_at REAL NOT NULL DEFAULT 0, removing INTEGER NOT NULL DEFAULT 0,
    UNIQUE(completion_run,kind,resource)
)"""
MAX_ATTEMPTS = 5


def record(s, finish, task, kind, resource, snapshot, reason=None):
    s.db.execute("""INSERT OR IGNORE INTO cleanup_resources
                    (id,completion_run,task_id,kind,resource,snapshot,state,reason)
                    VALUES(?,?,?,?,?,?,?,?)""",
                 (uid(), finish, task, kind, resource, dump(snapshot), "preserved" if reason else "waiting", reason))


def identity(root):
    tree = cleanup.linked_tree(root)
    if not tree or tree[0] != root:
        return None
    common = tree[1]
    git = ["git", "--no-replace-objects", "-C", str(root)]
    admin = Path(integration.command(*git, "rev-parse", "--absolute-git-dir"))
    branch = integration.command(*git, "rev-parse", "--abbrev-ref", "HEAD")
    head = integration.command(*git, "rev-parse", "--verify", "HEAD")
    root_stat, admin_stat = root.stat(), admin.stat()
    return dict(common=str(common), admin=str(admin), branch=branch, head=head,
                root_id=[root_stat.st_dev, root_stat.st_ino],
                admin_id=[admin_stat.st_dev, admin_stat.st_ino])


def git_resources(s, finish, run, proof):
    snap = json.loads(run["snapshot"])
    for file in cleanup.result_paths(run["links"], snap.get("cwd")):
        root, pinned, reason = file, None, None
        try:
            root = cleanup.git_root(file)
            if root is None:
                continue
            if (root / ".git").is_dir():
                reason = "Git 주 저장소입니다."
            else:
                pinned = identity(root)
                if not pinned:
                    reason = "등록된 연결 워크트리인지 확인할 수 없습니다."
        except (OSError, BoardError, subprocess.TimeoutExpired) as error:
            reason = "완료 시점의 Git 등록 정보를 확인할 수 없습니다. " + str(error)
        record(s, finish, run["task_id"], "worktree", str(root), {
            "identity": pinned, "proof": proof, "run_id": run["id"],
        }, reason)


def enqueue(s, run, task, proof):
    children = [child for child in s.children(task["id"]) if child["status"] == "done"]
    # The aggregate copies child links. Attribute each such resource to its original run.
    for card in [*children, task]:
        accepted = s.one("""SELECT * FROM runs WHERE task_id=? AND state='accepted'
                            ORDER BY rowid DESC LIMIT 1""", card["id"])
        if accepted:
            git_resources(s, run["id"], accepted, proof if isinstance(proof, list) else [])
        for session in s.rows("""SELECT id,agent_id,chat_url,json_extract(snapshot,'$.executor_home') AS executor_home FROM runs
                                 WHERE task_id=? AND executor='paseo' ORDER BY rowid DESC""", card["id"]):
            record(s, run["id"], card["id"], "session",
                   session["chat_url"] or session["agent_id"] or session["id"], session)


def summary(s, task_id):
    return s.rows("""SELECT id,kind,resource,state,reason,attempts FROM cleanup_resources
                     WHERE task_id=? ORDER BY rowid""", task_id)


def retry(s, id, resource_id):
    require(s.can_cleanup(s.task(id)), "완료한 카드에서 정리를 재시도하세요.")
    s.db.execute("""UPDATE cleanup_resources SET state='waiting',reason=NULL,attempts=0,next_at=0
                    WHERE id=? AND task_id=? AND state='failed'""", (resource_id, id))
    return summary(s, id)


def session_reason(s, task_id, snapshot):
    run = s.one("SELECT * FROM runs WHERE id=?", snapshot["id"])
    agent, url = snapshot["agent_id"], snapshot["chat_url"]
    if not run or not agent or not url or run["agent_id"] != agent or run["chat_url"] != url:
        return "카드 전용 세션의 소유 관계를 확인할 수 없습니다."
    if s.one("""SELECT 1 FROM runs WHERE (agent_id=? OR chat_url=?) AND
                 (task_id!=? OR json_extract(snapshot,'$.assignment.po_chat_url') IS NOT NULL)""",
             agent, url, task_id):
        return "다른 카드와 공유하거나 재사용하는 세션입니다."
    require(not s.one("""SELECT 1 FROM jobs j JOIN runs target ON target.id=j.target_id
                         JOIN runs source ON source.id=j.run_id
                         WHERE (target.agent_id=? OR source.task_id=?) AND j.phase!='done'""", agent, task_id),
            "세션의 마지막 전달이 끝날 때까지 기다립니다.")
    require(not s.one("""SELECT 1 FROM decisions WHERE po_chat_url=?
                         AND json_extract(context,'$.superseded_by') IS NULL
                         AND (answered_at IS NULL OR delivery IN ('queued','failed'))""", url),
            "세션의 결정 또는 답변 전달이 남았습니다.")
    require(not s.one("""SELECT 1 FROM runs WHERE agent_id=? AND mode!='plan'
                         AND state IN ('queued','working','review')""", agent),
            "세션에 진행 중인 실행이 있습니다.")
    return None


def archive(s, task_id, snapshot):
    from . import worker
    reason = session_reason(s, task_id, snapshot)
    if reason:
        return reason
    reply = worker.exchange("paseo", {"op": "archive", "run_id": snapshot["id"],
                                    "agent_id": snapshot["agent_id"], "chat_url": snapshot["chat_url"],
                                    "executor_home": snapshot.get("executor_home")})
    require(reply.get("archived_at"), "Paseo에서 세션 보관을 확인하지 못했습니다.")
    return None


def shared(s, root, owner):
    protected = s.rows("""SELECT cwd AS path FROM projects WHERE cwd IS NOT NULL
                          UNION SELECT path FROM project_folders""")
    if any(Path(item["path"]).resolve().is_relative_to(root) for item in protected):
        return True
    original = s.one("""SELECT t.parent_id FROM runs r JOIN tasks t ON t.id=r.task_id
                        WHERE r.id=?""", owner)
    for task in s.rows("""SELECT t.id, p.cwd, COALESCE(json_extract(t.body,'$.links'),'[]') AS links
                         FROM tasks t JOIN projects p ON p.id=t.project_id
                         WHERE t.id!=(SELECT task_id FROM runs WHERE id=?)""", owner):
        if any(file.is_relative_to(root) for file in cleanup.result_paths(task["links"], task["cwd"])):
            return True
    for run in s.rows("""SELECT id,task_id,mode,state,links,json_extract(snapshot,'$.cwd') AS cwd
                         FROM runs"""):
        if run["id"] == owner:
            continue
        if run["cwd"] and Path(run["cwd"]).resolve().is_relative_to(root):
            return True
        copied = (original and original["parent_id"] == run["task_id"] and
                  run["mode"] in ("aggregate", "batch") and run["state"] == "accepted")
        if not copied and any(file.is_relative_to(root) for file in cleanup.result_paths(run["links"], run["cwd"])):
            return True
    return False


SSH_REMOTE = re.compile(
    r"(?:git@(?P<scp>[a-zA-Z0-9][a-zA-Z0-9.-]*):|"
    r"ssh://git@(?P<host>[a-zA-Z0-9][a-zA-Z0-9.-]*)(?::(?P<port>[0-9]{1,5}))?/)"
    r"(?P<slug>[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)"
)


def github_ssh_remote(root, match):
    # OpenSSH's effective settings only describe Git's destination with its standard transport.
    if any(key in os.environ for key in ("GIT_SSH", "GIT_SSH_COMMAND")):
        return None
    if cleanup.git("-C", root, "config", "--get", "core.sshCommand").returncode != 1:
        return None
    variant = cleanup.git("-C", root, "config", "--get", "ssh.variant")
    if variant.returncode not in (0, 1):
        return None
    if os.environ.get("GIT_SSH_VARIANT", variant.stdout.strip() or "auto") not in ("auto", "ssh"):
        return None

    host = match["scp"] or match["host"]
    port = ["-p", match["port"]] if match["port"] else []
    try:
        config = subprocess.run(["ssh", "-G", *port, "--", f"git@{host}"], cwd=root,
                                capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        return None
    if config.returncode:
        return None
    settings = dict(line.split(" ", 1) for line in config.stdout.splitlines() if " " in line)
    if (settings.get("hostname", "").lower() != "github.com" or settings.get("port") != "22"
            or settings.get("user") != "git"):
        return None
    if any(settings.get(key, "none").lower() != "none"
           for key in ("proxycommand", "proxyjump", "hostkeyalias", "knownhostscommand")):
        return None
    return "https://github.com/" + match["slug"]


def matching_remote(root, origin, repository):
    # Keep the SSH path intact until it has passed the strict owner/repository pattern.
    expected = repository.removesuffix("/").removesuffix(".git")
    actual = origin.removesuffix("/")
    if integration.GITHUB.fullmatch(expected):
        ssh = SSH_REMOTE.fullmatch(actual)
        if ssh:
            actual = github_ssh_remote(root, ssh)
            if actual is None:
                return False
    return actual.removesuffix(".git") == expected


def matching_proof(root, pinned, proofs):
    for proof in proofs:
        if pinned["head"] != proof["commit"] or pinned["branch"] != proof["source_branch"]:
            continue
        repo = proof["repository"]
        if Path(repo).is_absolute():
            location = Path(repo).resolve()
            if Path(pinned["common"]).resolve() not in (location, location / ".git"):
                continue
        else:
            remote = cleanup.git("-C", root, "remote", "get-url", "origin")
            if remote.returncode or not matching_remote(root, remote.stdout.removesuffix("\n"), repo):
                continue
        return proof
    return None


def remove(s, item, snapshot):
    root, pinned = Path(item["resource"]), snapshot["identity"]
    if not pinned:
        return "완료 시점의 Git 등록 정보를 확인할 수 없습니다."
    if item["removing"] and not os.path.lexists(root) and not os.path.lexists(pinned["admin"]):
        branch = cleanup.git("--git-dir", pinned["common"], "show-ref", "--verify",
                             "refs/heads/" + pinned["branch"])
        if branch.returncode == 0 and branch.stdout.split()[0] == pinned["head"]:
            return None
    if root.resolve() != root or identity(root) != pinned:
        return "워크트리 경로, 등록, 브랜치 또는 HEAD가 완료 기록과 다릅니다."
    if shared(s, root, snapshot["run_id"]):
        return "프로젝트 원본 또는 다른 실행에서 참조하는 경로입니다."
    if (Path(pinned["admin"]) / "locked").exists():
        return "잠긴 워크트리입니다."
    if pinned["branch"] == "HEAD":
        return "분리된 HEAD입니다."
    proof = matching_proof(root, pinned, snapshot["proof"])
    if not proof:
        return "현재 HEAD와 일치하는 저장소·브랜치·반영 근거가 없습니다."
    try:
        integration.verify(proof, proof.get("pr_url"))
    except (integration.VerificationUnavailable, KeyError, TypeError) as error:
        raise BoardError("대상 반영 근거를 다시 조회해야 합니다. " + str(error)) from error
    except BoardError as error:
        return "대상에 현재 HEAD가 반영됐는지 재확인할 수 없습니다. " + str(error)
    if shared(s, root, snapshot["run_id"]):
        return "제거 직전에 프로젝트 원본 또는 다른 실행의 참조를 확인했습니다."
    if identity(root) != pinned:
        return "제거 직전에 Git 등록 또는 HEAD가 바뀌었습니다."
    if (Path(pinned["admin"]) / "locked").exists():
        return "제거 직전에 워크트리가 잠겼습니다."
    # Git's own no-force check is the final guard against changes after this check.
    try:
        common = cleanup.removable(root)
    except integration.VerificationUnavailable:
        raise
    except BoardError as error:
        return str(error)
    removed = cleanup.git("--git-dir", common, "worktree", "remove", "--", root)
    require(not removed.returncode, removed.stderr.strip() or "Git 워크트리를 제거할 수 없습니다.")
    return None


def pending(s):
    return s.one("SELECT 1 FROM cleanup_resources WHERE state='waiting' LIMIT 1")


def deliver_due(s):
    item = s.one("""SELECT * FROM cleanup_resources WHERE state='waiting' AND next_at<=?
                    ORDER BY next_at,rowid LIMIT 1""", time.time())
    if not item:
        return False
    with cleanup.resource_lock(s):
        # Persist the intent before the external mutation so restart can reconcile it.
        with s.transaction():
            item = s.one("SELECT * FROM cleanup_resources WHERE id=? AND state='waiting' AND next_at<=?", item["id"], time.time())
            if not item:
                return True
            if item["kind"] == "worktree":
                pinned = json.loads(item["snapshot"])["identity"]
                if pinned and os.path.lexists(item["resource"]) and os.path.lexists(pinned["admin"]):
                    s.db.execute("UPDATE cleanup_resources SET removing=1 WHERE id=?", (item["id"],))
        with s.transaction():
            item_now = s.one("SELECT * FROM cleanup_resources WHERE id=?", item["id"])
            if not item_now:
                return True
            attempts = item_now["attempts"] + 1
            state, reason = "success", None
            try:
                snapshot = json.loads(item["snapshot"])
                if not s.can_cleanup(s.task(item["task_id"])):
                    reason = "카드의 최종 완료 상태가 변경됐습니다."
                elif item["kind"] == "session":
                    reason = archive(s, item["task_id"], snapshot)
                else:
                    reason = remove(s, item_now, snapshot)
                if reason:
                    state = "preserved"
            except (BoardError, OSError, subprocess.TimeoutExpired) as error:
                state = "failed" if attempts >= MAX_ATTEMPTS else "waiting"
                reason = str(error)
            s.db.execute("""UPDATE cleanup_resources SET state=?,reason=?,attempts=?,next_at=?
                            WHERE id=?""", (state, reason, attempts, time.time() + 4 ** attempts, item["id"]))
    return True
