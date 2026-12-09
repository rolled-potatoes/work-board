"""Clean up resources attached to a completed card."""
import fcntl
import json
import subprocess
from contextlib import contextmanager
from os.path import lexists
from pathlib import Path
from urllib.parse import unquote, urlsplit

from . import integration
from .db import BoardError, require


def result_paths(links, cwd):
    for link in json.loads(links):
        if not link or "\x00" in link:
            continue
        try:
            if link.startswith("file://"):
                url = urlsplit(link)
                if url.netloc not in ("", "localhost") or not url.path.startswith("/"):
                    continue
                link = unquote(url.path)
            elif "://" in link:
                continue
            path = Path(link)
            if path.is_absolute() or cwd:
                yield (Path(cwd) / path if not path.is_absolute() else path).resolve()
        except (ValueError, OSError, RuntimeError):
            continue


def git(*args):
    return subprocess.run(["git", *map(str, args)], capture_output=True, text=True, timeout=15)


def git_root(path):
    # A missing result file may still identify a registered checkout.
    return next((root for root in (path, *path.parents) if lexists(root / ".git")), None)


def linked_tree(path):
    root = git_root(path)
    if root is None:
        return None
    marker = root / ".git"
    if not marker.is_file():
        return None
    info = git("-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir")
    if info.returncode or len(info.stdout.splitlines()) != 2:
        return None
    common, admin = map(Path, info.stdout.splitlines())
    if admin.parent != common / "worktrees":
        return None
    backlink = admin / "gitdir"
    if backlink.is_file() and Path(backlink.read_text().rstrip("\n")).resolve() == marker:
        return root, common
    return None


def candidates(s, id):
    require(s.can_cleanup(s.task(id)), "완료한 카드에서 정리하세요.")
    rows = s.rows("""SELECT r.task_id, r.links, json_extract(r.snapshot,'$.cwd') AS cwd,
                            json_extract(t.body,'$.title') AS title
                     FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.links!='[]' ORDER BY r.rowid""")
    paths = [(r, list(result_paths(r["links"], r["cwd"]))) for r in rows]
    trees = set()
    for r, files in paths:
        if r["task_id"] == id:
            for file in files:
                tree = linked_tree(file)
                if tree:
                    trees.add(tree[0])
    result = []
    for root in sorted(trees):
        shared = {r["task_id"]: r["title"] for r, files in paths if r["task_id"] != id
                  and any(file.is_relative_to(root) for file in files)}
        result.append({"path": str(root), "shared": [{"id": key, "title": title} for key, title in shared.items()]})
    return result


def removable(path):
    root = Path(path)
    tree = linked_tree(root)
    require(tree and tree[0] == root, f"워크트리 등록이 바뀌었습니다: {path}")
    require(git("-C", root, "symbolic-ref", "--quiet", "HEAD").returncode == 0,
            f"커밋을 보존할 브랜치가 없습니다: {path}")
    status = git("-C", root, "status", "--porcelain=v2", "--ignored", "--untracked-files=all", "--ignore-submodules=none")
    if status.returncode:
        raise integration.VerificationUnavailable(f"Git 작업 상태를 확인할 수 없습니다. {path}")
    require(not any(line.startswith(("1 ", "2 ", "u ")) and line.split()[2].startswith("S")
                    for line in status.stdout.splitlines()), f"서브모듈에 변경이 있습니다. {path}")
    require(not status.stdout, f"변경 파일 또는 로컬 파일이 있어 정리할 수 없습니다. {path}")
    return tree[1]


@contextmanager
def resource_lock(s):
    with open(str(s.path) + ".cleanup.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def cleanup(s, id, worktrees=()):
    with resource_lock(s):
        return manual_cleanup(s, id, worktrees)


def manual_cleanup(s, id, worktrees):
    from .auto_cleanup import identity, remove

    selected = list(dict.fromkeys(worktrees))
    pinned = {}
    if selected:
        allowed = {item["path"]: item["shared"] for item in candidates(s, id)}
        require(set(selected) <= allowed.keys(), "후보 목록이 바뀌었습니다. 다시 열어 선택하세요.")
        for path in selected:
            for shared in allowed[path]:
                task = s.task(shared["id"])
                require(task["status"] != "awaiting" and
                        (task["status"] != "done" or s.can_cleanup(task)),
                        f"공유 카드의 최종 확인을 기다리세요: {task['title']}")
            pinned[path] = identity(Path(path))
            removable(path)
    result = archive_sessions(s, id)
    for path in selected:
        with s.transaction():
            require(s.can_cleanup(s.task(id)), "완료한 카드에서 정리하세요.")
            recorded = s.one("""SELECT * FROM cleanup_resources WHERE kind='worktree' AND resource=?
                                ORDER BY rowid DESC LIMIT 1""", path)
            if recorded:
                require(recorded["task_id"] == id and recorded["state"] != "success",
                        "다른 정리 작업의 워크트리이거나 이미 정리된 워크트리입니다.")
                require(pinned[path] is not None and json.loads(recorded["snapshot"])["identity"] == pinned[path],
                        f"완료 기록 이후 워크트리 등록이 바뀌었습니다: {path}")
                s.db.execute("UPDATE cleanup_resources SET removing=1 WHERE id=?", (recorded["id"],))
        with s.transaction():
            require(s.can_cleanup(s.task(id)), "완료한 카드에서 정리하세요.")
            require(pinned[path] is not None and identity(Path(path)) == pinned[path],
                    f"워크트리 등록이 바뀌었습니다: {path}")
            # A different card may have finished while the removal intent was committed.
            latest = s.one("""SELECT id FROM cleanup_resources WHERE kind='worktree' AND resource=?
                              ORDER BY rowid DESC LIMIT 1""", path)
            require((latest or {}).get("id") == (recorded or {}).get("id"),
                    "워크트리의 정리 기록이 바뀌었습니다. 다시 확인하세요.")
            if recorded:
                reason = remove(s, recorded, json.loads(recorded["snapshot"]))
                require(not reason, reason)
            else:
                common = removable(path)
                removed = git("--git-dir", common, "worktree", "remove", "--", path)
                require(not removed.returncode, f"{path} 정리 실패: {removed.stderr.strip()}")
            s.db.execute("""UPDATE cleanup_resources SET state='success',reason=NULL
                            WHERE task_id=? AND kind='worktree' AND resource=? AND state!='success'""", (id, path))
    return dict(result, removed_worktrees=selected)


def archive_sessions(s, id):
    from .auto_cleanup import archive
    with s.transaction(write=False):
        require(s.can_cleanup(s.task(id)), "완료한 카드에서 세션을 정리하세요.")
        pending = s.one("""SELECT 1 FROM jobs j JOIN runs r ON r.id=j.target_id
                           WHERE r.task_id=? AND r.executor='paseo' AND j.phase!='done'""", id)
        require(not pending, "대기 중인 전달이 있습니다. 전달이 끝난 뒤 다시 시도하세요.")
        runs = s.rows("""SELECT id,agent_id,chat_url,json_extract(snapshot,'$.executor_home') AS executor_home FROM runs r WHERE task_id=? AND executor='paseo'
                         AND json_extract(snapshot,'$.assignment.po_chat_url') IS NULL
                         AND NOT EXISTS (SELECT 1 FROM runs shared WHERE shared.agent_id=r.agent_id AND shared.task_id!=r.task_id)
                         ORDER BY rowid""", id)
    archived = 0
    for run in runs:
        require(run["agent_id"] and run["chat_url"], "실행에 연결된 세션을 확인할 수 없습니다.")
        if s.one("""SELECT 1 FROM cleanup_resources WHERE task_id=? AND kind='session'
                     AND resource=? AND state='success'""", id, run["chat_url"]):
            archived += 1
            continue
        try:
            with s.transaction():
                reason = archive(s, id, run)
                if reason:
                    continue
                s.db.execute("""UPDATE cleanup_resources SET state='success',reason=NULL
                                WHERE task_id=? AND kind='session' AND resource=? AND state!='success'""",
                             (id, run["chat_url"]))
                archived += 1
        except subprocess.TimeoutExpired as e:
            raise BoardError("Paseo 세션 보관 응답을 기다리다 시간이 초과되었습니다. 다시 시도하세요.") from e
    return {"archived_sessions": archived}
