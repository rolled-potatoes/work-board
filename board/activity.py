"""Activity used by the kanban. Existing event timestamps remain the source of truth."""
from datetime import datetime, timedelta

from . import db

PERIODS = {"24h": 24, "7d": 168, "all": None}


def migrate(s):
    columns = s.rows("PRAGMA table_info(tasks)")
    if not columns:
        return
    if not any(column["name"] == "changed_at" for column in columns):
        s.db.execute("ALTER TABLE tasks ADD COLUMN changed_at TEXT")
    s.db.execute("""CREATE TRIGGER IF NOT EXISTS task_activity AFTER UPDATE OF body,status,revision ON tasks
                    WHEN NEW.body IS NOT OLD.body OR NEW.status IS NOT OLD.status
                      OR NEW.revision IS NOT OLD.revision
                    BEGIN UPDATE tasks SET changed_at=workboard_now() WHERE id=NEW.id; END""")


def visible_roots(s, project_ids, period):
    db.require(period in PERIODS, "조회 기간을 확인하세요.", "invalid")
    if not project_ids:
        return []
    upper = db.now()
    lower = ((datetime.fromisoformat(upper) - timedelta(hours=PERIODS[period]))
             .isoformat(timespec="milliseconds")) if PERIODS[period] else None
    return [row["root"] for row in s.rows("""
        WITH selected AS (
            SELECT id, COALESCE(parent_id,id) AS root, created_at, changed_at
            FROM tasks WHERE project_id IN (SELECT value FROM json_each(?))
        ), events AS (
            SELECT id, created_at AS at FROM selected
            UNION ALL SELECT id, changed_at FROM selected
            UNION ALL SELECT r.task_id, r.created_at FROM runs r JOIN selected t ON t.id=r.task_id
            UNION ALL SELECT r.task_id, r.submitted_at FROM runs r JOIN selected t ON t.id=r.task_id
            UNION ALL SELECT r.task_id, r.reviewed_at FROM runs r JOIN selected t ON t.id=r.task_id
            UNION ALL SELECT r.task_id, c.completed_at FROM completion_reviews c
                      JOIN runs r ON r.id=c.run_id JOIN selected t ON t.id=r.task_id
            UNION ALL SELECT r.task_id, r.created_at FROM task_reports r JOIN selected t ON t.id=r.task_id
            UNION ALL SELECT json_extract(context,'$.task_id'), created_at FROM decisions
            UNION ALL SELECT json_extract(context,'$.task_id'), answered_at FROM decisions
        )
        SELECT t.root FROM selected t JOIN events e ON t.id=e.id
        GROUP BY t.root HAVING ? IS NULL OR MAX(e.at) BETWEEN ? AND ?
        """, db.dump(project_ids), lower, lower, upper)]
