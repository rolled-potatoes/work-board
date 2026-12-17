"""Local storage. Board mutations and their pending deliveries commit together."""
import json
import os
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path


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


SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT, created_at TEXT NOT NULL, archived_at TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
    parent_id TEXT REFERENCES tasks, status TEXT NOT NULL DEFAULT 'todo',
    owner TEXT, revision INTEGER NOT NULL DEFAULT 1, body TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_tasks ON tasks(project_id, parent_id);
CREATE TABLE IF NOT EXISTS dependencies (
    task_id TEXT NOT NULL REFERENCES tasks, predecessor TEXT NOT NULL REFERENCES tasks,
    PRIMARY KEY (task_id, predecessor)
);
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks,
    mode TEXT NOT NULL, state TEXT NOT NULL, batch_id TEXT REFERENCES runs,
    snapshot TEXT NOT NULL, executor TEXT, provider TEXT, agent_id TEXT, chat_url TEXT,
    result TEXT, evidence TEXT, links TEXT NOT NULL DEFAULT '[]', review_note TEXT,
    created_at TEXT NOT NULL, submitted_at TEXT, reviewed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_execution ON runs(task_id)
    WHERE mode != 'plan' AND state IN ('queued','working','review');
CREATE UNIQUE INDEX IF NOT EXISTS one_planner ON runs(task_id) WHERE mode = 'plan';
CREATE INDEX IF NOT EXISTS task_runs ON runs(task_id);
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs, target_id TEXT NOT NULL REFERENCES runs,
    kind TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'send', attempts INTEGER NOT NULL DEFAULT 0,
    next_at REAL NOT NULL DEFAULT 0, error TEXT,
    UNIQUE(run_id,kind)
);
CREATE TABLE IF NOT EXISTS requests (
    key TEXT PRIMARY KEY, intent TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs
);
"""


PROJECT_FOLDERS = """CREATE TABLE project_folders (
    project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, path TEXT NOT NULL,
    PRIMARY KEY(project_id, path)
)"""


class Store:
    def __init__(self, path=None):
        self.path = Path(path or database()).resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(self.path, timeout=20, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.create_function("workboard_now", 0, lambda: now())
        self.db.execute("PRAGMA foreign_keys=ON")
        version = self.db.execute("PRAGMA user_version").fetchone()[0]
        if version != 8:
            with self.transaction():
                version = self.db.execute("PRAGMA user_version").fetchone()[0]
                if version == 0:
                    for statement in SCHEMA.split(";"):
                        if statement.strip():
                            self.db.execute(statement)
                elif version == 1:
                    self.db.execute("ALTER TABLE projects ADD COLUMN archived_at TEXT")
                if version in (0, 1, 2):
                    self.db.execute(PROJECT_FOLDERS)
                if version in (0, 1, 2, 3):
                    from .decisions import SCHEMA as DECISIONS_SCHEMA
                    self.db.execute(DECISIONS_SCHEMA)
                if version in (0, 1, 2, 3, 4):
                    from .completion import SCHEMA as COMPLETION_SCHEMA
                    self.db.execute(COMPLETION_SCHEMA)
                    self.db.execute("PRAGMA user_version=5")
                if version in range(6):
                    from .models import SCHEMA as MODELS_SCHEMA
                    for statement in MODELS_SCHEMA:
                        self.db.execute(statement)
                if version in range(7):
                    from .models import migrate_policy
                    migrate_policy(self)
                    self.db.execute("PRAGMA user_version=7")
                if version in range(8):
                    from . import activity, auto_cleanup
                    activity.migrate(self)
                    self.db.execute(auto_cleanup.SCHEMA)
                    self.db.execute("PRAGMA user_version=8")
                elif version != 8:
                    raise BoardError(f"지원하지 않는 DB 판본입니다 ({version}).")
        from .sessions import ensure_tables
        ensure_tables(self)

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
    def _decode_task(row, after):
        row.update(json.loads(row.pop("body")))
        row.setdefault("grade", "")
        row.setdefault("completion_kind", "")
        row["after"] = after
        return row

    def tasks(self, project):
        dependencies = {}
        for task_id, predecessor in self.db.execute(
            """SELECT d.task_id, d.predecessor FROM dependencies d JOIN tasks t ON t.id=d.task_id
               WHERE t.project_id=? ORDER BY d.task_id, d.predecessor""", (project,)
        ):
            dependencies.setdefault(task_id, []).append(predecessor)
        return [self._decode_task(row, dependencies.get(row["id"], []))
                for row in self.rows("SELECT * FROM tasks WHERE project_id=? ORDER BY rowid", project)]

    def children(self, id):
        return [self.task(r[0]) for r in self.db.execute(
            "SELECT id FROM tasks WHERE parent_id=? ORDER BY rowid", (id,))]

    def run(self, id):
        row = self.one("SELECT * FROM runs WHERE id=?", id)
        require(row, "실행을 찾을 수 없습니다.", "not_found")
        row["snapshot"] = json.loads(row["snapshot"])
        row["links"] = json.loads(row["links"])
        row["deliveries"] = self.rows(
            "SELECT id,kind,phase,attempts,error FROM jobs WHERE run_id=? ORDER BY rowid", id)
        for job in row["deliveries"]:
            receipt = self.one("SELECT evidence FROM model_receipts WHERE job_id=?", job["id"])
            job["model_evidence"] = json.loads(receipt["evidence"]) if receipt else None
            message = self.one("SELECT selection FROM model_messages WHERE job_id=?", job["id"])
            if message:
                job["model_selection"] = json.loads(message["selection"])
            history = self.rows("SELECT selection,error,previous_request FROM model_replacements WHERE job_id=? ORDER BY rowid", job["id"])
            job["previous_attempts"] = [{"message_id": json.loads(r["previous_request"])["message_id"],
                                         "selection": json.loads(r["previous_request"])["selection"],
                                         "error": r["error"]} for r in history]
            if history:
                job["model_selection"] = json.loads(history[-1]["selection"])
        return row

    def can_cleanup(self, task):
        if task["status"] != "done":
            return False
        if not task["parent_id"] or self.task(task["parent_id"])["status"] == "done":
            return True
        return not self.one("""SELECT 1 FROM completion_reviews c JOIN runs r ON r.id=c.run_id
                               WHERE r.task_id=?""", task["id"])

    def active(self, task_id):
        row = self.one("""SELECT id FROM runs WHERE task_id=? AND mode!='plan'
                          AND state IN ('queued','working','review')""", task_id)
        return self.run(row["id"]) if row else None

    def history(self, task_id):
        return [self.run(r[0]) for r in self.db.execute(
            "SELECT id FROM runs WHERE task_id=? ORDER BY rowid DESC", (task_id,))]

    def detail(self, id):
        return {**self.task(id), "children": self.children(id), "runs": self.history(id)}

    def status(self, id, status):
        self.db.execute("UPDATE tasks SET status=? WHERE id=?", (status, id))

    def enqueue(self, run_id, target_id, kind):
        self.db.execute("INSERT OR IGNORE INTO jobs(id,run_id,target_id,kind) VALUES(?,?,?,?)",
                        (uid(), run_id, target_id, kind))
