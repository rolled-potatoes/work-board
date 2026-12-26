"""Local storage. Board mutations and their pending deliveries commit together."""
import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from . import schema


class BoardError(ValueError):
    def __init__(self, message, code="invalid"):
        super().__init__(message)
        self.code = code


def require(condition, message, code="conflict"):
    if not condition:
        raise BoardError(message, code)


def uid():
    return str(uuid.uuid4())


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def database():
    base = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state"))
    return Path(os.environ.get("WORKBOARD_DB", base / "workboard/board.db")).expanduser().resolve()


# Cards from earlier builds keep their stored status. Everything else sees the current four.
EARLIER = {"planning": "todo", "ready": "todo", "review": "awaiting"}


class Store:
    def __init__(self, path=None):
        self.path = Path(path or database()).resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(self.path, timeout=20, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.create_function("workboard_now", 0, lambda: now())
        self.db.execute("PRAGMA foreign_keys=ON")
        mode = self.db.execute("PRAGMA journal_mode").fetchone()[0].lower()
        if mode not in ("wal", "memory"):
            self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        if self.version() != schema.VERSION:
            with self.transaction():
                # Another process may have created the tables while this one waited.
                if self.version() == 0:
                    for statement in schema.TABLES:
                        self.db.execute(statement)
                    self.db.execute(f"PRAGMA user_version={schema.VERSION}")
                elif self.version() != schema.VERSION:
                    raise BoardError(f"지원하지 않는 DB 판본입니다 ({self.version()}). "
                                     "7 이하는 커밋 57333af를 설치해 한 번 연 뒤 다시 여세요.")
        from .sessions import ensure_tables
        ensure_tables(self)

    def version(self):
        return self.db.execute("PRAGMA user_version").fetchone()[0]

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.db.close()

    @contextmanager
    def transaction(self, write=True):
        self.db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        try:
            yield
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    def rows(self, sql, *args):
        return [dict(row) for row in self.db.execute(sql, args)]

    def one(self, sql, *args):
        row = self.db.execute(sql, args).fetchone()
        return dict(row) if row is not None else None

    def projects(self, archived=False):
        rows = self.rows("SELECT * FROM projects WHERE (archived_at IS NOT NULL)=? ORDER BY rowid", archived)
        if not rows:
            return []
        folders = {}
        for project_id, path in self.db.execute(
            """SELECT f.project_id, f.path FROM project_folders f
               JOIN projects p ON p.id=f.project_id
               WHERE (p.archived_at IS NOT NULL)=? ORDER BY f.rowid""",
            (archived,),
        ):
            folders.setdefault(project_id, []).append(path)
        for row in rows:
            row["work_paths"] = folders.get(row["id"], [])
        return rows

    def project(self, id):
        row = self.one("SELECT * FROM projects WHERE id=?", id)
        require(row, "프로젝트를 찾을 수 없습니다.", "not_found")
        row["work_paths"] = [r[0] for r in self.db.execute(
            "SELECT path FROM project_folders WHERE project_id=? ORDER BY rowid", (id,))]
        return row

    def task(self, id):
        row = self.one("SELECT * FROM tasks WHERE id=?", id)
        require(row, "카드를 찾을 수 없습니다.", "not_found")
        after = [r[0] for r in self.db.execute(
            "SELECT predecessor FROM dependencies WHERE task_id=? ORDER BY predecessor", (id,))]
        return self._decode_task(row, after)

    @staticmethod
    def _decode_task(row, after, include_body=True):
        if include_body:
            row.update(json.loads(row.pop("body")))
            row.pop("completion_kind", None)
        row.setdefault("grade", "")
        row["status"] = EARLIER.get(row["status"], row["status"])
        row["after"] = after
        return row

    def tasks(self, project, include_body=True):
        return self.tasks_for_projects([project], include_body=include_body)

    def tasks_for_projects(self, project_ids, include_body=True):
        if not project_ids:
            return []
        ids_json = dump(list(project_ids))
        dependencies = {}
        for task_id, predecessor in self.db.execute(
            """SELECT d.task_id, d.predecessor FROM dependencies d JOIN tasks t ON t.id=d.task_id
               WHERE t.project_id IN (SELECT value FROM json_each(?)) ORDER BY d.task_id, d.predecessor""",
            (ids_json,),
        ):
            dependencies.setdefault(task_id, []).append(predecessor)
        columns = ("*" if include_body else
                   "id, project_id, parent_id, status, owner, revision, created_at, changed_at, "
                   "json_extract(body,'$.title') AS title, COALESCE(json_extract(body,'$.grade'),'') AS grade")
        return [
            self._decode_task(row, dependencies.get(row["id"], []), include_body=include_body)
            for row in self.rows(
                f"SELECT {columns} FROM tasks WHERE project_id IN (SELECT value FROM json_each(?)) ORDER BY rowid",
                ids_json,
            )
        ]

    def children(self, id):
        dependencies = {}
        for task_id, predecessor in self.db.execute(
            """SELECT d.task_id, d.predecessor FROM dependencies d JOIN tasks t ON t.id=d.task_id
               WHERE t.parent_id=? ORDER BY d.task_id, d.predecessor""",
            (id,),
        ):
            dependencies.setdefault(task_id, []).append(predecessor)
        return [
            self._decode_task(row, dependencies.get(row["id"], []))
            for row in self.rows("SELECT * FROM tasks WHERE parent_id=? ORDER BY rowid", id)
        ]

    def status(self, id, status):
        self.db.execute("UPDATE tasks SET status=? WHERE id=?", (status, id))
