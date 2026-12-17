"""Tables for a new database, kept at version 8 so the previous build can open it.

The execution tables are read for history only. Nothing writes to them any more.
"""
VERSION = 8
TABLES = (
    """CREATE TABLE projects (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, cwd TEXT, created_at TEXT NOT NULL, archived_at TEXT
    )""",
    """CREATE TABLE tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects,
        parent_id TEXT REFERENCES tasks, status TEXT NOT NULL DEFAULT 'todo',
        owner TEXT, revision INTEGER NOT NULL DEFAULT 1, body TEXT NOT NULL, created_at TEXT NOT NULL,
        changed_at TEXT
    )""",
    "CREATE INDEX project_tasks ON tasks(project_id, parent_id)",
    """CREATE TRIGGER task_activity AFTER UPDATE OF body,status,revision ON tasks
       WHEN NEW.body IS NOT OLD.body OR NEW.status IS NOT OLD.status OR NEW.revision IS NOT OLD.revision
       BEGIN UPDATE tasks SET changed_at=workboard_now() WHERE id=NEW.id; END""",
    """CREATE TABLE dependencies (
        task_id TEXT NOT NULL REFERENCES tasks, predecessor TEXT NOT NULL REFERENCES tasks,
        PRIMARY KEY (task_id, predecessor)
    )""",
    """CREATE TABLE project_folders (
        project_id TEXT NOT NULL REFERENCES projects ON DELETE CASCADE, path TEXT NOT NULL,
        PRIMARY KEY(project_id, path)
    )""",
    """CREATE TABLE decisions (
        id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
        context TEXT NOT NULL, question TEXT NOT NULL, impact TEXT NOT NULL,
        options TEXT NOT NULL, recommendation TEXT NOT NULL, po_chat_url TEXT NOT NULL,
        created_at TEXT NOT NULL, answer TEXT, answer_kind TEXT, answered_at TEXT,
        delivery TEXT, delivery_error TEXT, delivered_at TEXT
    )""",
    """CREATE TABLE board_model_policy(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), revision INTEGER NOT NULL,
        cells TEXT NOT NULL, conflicts TEXT NOT NULL
    )""",
    # Execution history of earlier builds.
    """CREATE TABLE runs (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks,
        mode TEXT NOT NULL, state TEXT NOT NULL, batch_id TEXT REFERENCES runs,
        snapshot TEXT NOT NULL, executor TEXT, provider TEXT, agent_id TEXT, chat_url TEXT,
        result TEXT, evidence TEXT, links TEXT NOT NULL DEFAULT '[]', review_note TEXT,
        created_at TEXT NOT NULL, submitted_at TEXT, reviewed_at TEXT
    )""",
    """CREATE UNIQUE INDEX one_execution ON runs(task_id)
       WHERE mode != 'plan' AND state IN ('queued','working','review')""",
    "CREATE UNIQUE INDEX one_planner ON runs(task_id) WHERE mode = 'plan'",
    "CREATE INDEX task_runs ON runs(task_id)",
    """CREATE TABLE jobs (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs, target_id TEXT NOT NULL REFERENCES runs,
        kind TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'send', attempts INTEGER NOT NULL DEFAULT 0,
        next_at REAL NOT NULL DEFAULT 0, error TEXT, UNIQUE(run_id,kind)
    )""",
    "CREATE TABLE requests (key TEXT PRIMARY KEY, intent TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES runs)",
    """CREATE TABLE completion_reviews (
        run_id TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
        decision_id TEXT REFERENCES decisions, proof TEXT, error TEXT, pr_urls TEXT, completed_at TEXT
    )""",
    """CREATE TABLE model_choices(task_id TEXT REFERENCES tasks ON DELETE CASCADE,
       purpose TEXT, selection TEXT NOT NULL, PRIMARY KEY(task_id,purpose))""",
    """CREATE TABLE model_messages(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       selection TEXT NOT NULL, prompt TEXT NOT NULL)""",
    """CREATE TABLE po_assignments(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       assignment TEXT NOT NULL)""",
    """CREATE TABLE model_waits(request_id TEXT PRIMARY KEY, task_id TEXT REFERENCES tasks ON DELETE CASCADE,
       mode TEXT NOT NULL, expected_revision INTEGER, reviewer TEXT, context TEXT NOT NULL,
       planner_id TEXT REFERENCES runs ON DELETE CASCADE, job_id TEXT NOT NULL)""",
    """CREATE TABLE model_replacements(request_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs ON DELETE CASCADE,
       message_id TEXT NOT NULL, intent TEXT NOT NULL, previous_request TEXT NOT NULL, selection TEXT NOT NULL, error TEXT NOT NULL)""",
    """CREATE TABLE model_receipts(job_id TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
       evidence TEXT NOT NULL)""",
    """CREATE TABLE cleanup_resources (
        id TEXT PRIMARY KEY, completion_run TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks ON DELETE CASCADE,
        kind TEXT NOT NULL, resource TEXT NOT NULL, snapshot TEXT NOT NULL,
        state TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        next_at REAL NOT NULL DEFAULT 0, removing INTEGER NOT NULL DEFAULT 0,
        UNIQUE(completion_run,kind,resource)
    )""",
)
