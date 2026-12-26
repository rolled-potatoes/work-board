"""Activity used by the kanban. Existing event timestamps remain the source of truth."""
from datetime import datetime, timedelta

from . import db

PERIODS = {"24h": 24, "7d": 168, "all": None}


def visible_roots(s, project_ids, period):
    db.require(period in PERIODS, "조회 기간을 확인하세요.", "invalid")
    if not project_ids:
        return []
    ids_json = db.dump(project_ids)
    if PERIODS[period] is None:
        return [row["root"] for row in s.rows(
            "SELECT DISTINCT COALESCE(parent_id, id) AS root FROM tasks WHERE project_id IN (SELECT value FROM json_each(?))",
            ids_json,
        )]
    upper = db.now()
    lower = (datetime.fromisoformat(upper) - timedelta(hours=PERIODS[period])).isoformat(timespec="milliseconds")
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
            UNION ALL SELECT ts.task_id, ts.started_at FROM task_sessions ts JOIN selected t ON t.id=ts.task_id
            UNION ALL SELECT ts.task_id, ts.ended_at FROM task_sessions ts JOIN selected t ON t.id=ts.task_id
            UNION ALL SELECT h.task_id, h.held_at FROM task_holds h JOIN selected t ON t.id=h.task_id
            UNION ALL SELECT t.id, d.created_at FROM decisions d JOIN selected t ON t.id=json_extract(d.context,'$.task_id')
            UNION ALL SELECT t.id, d.answered_at FROM decisions d JOIN selected t ON t.id=json_extract(d.context,'$.task_id')
            UNION ALL SELECT t.id, json_extract(d.context,'$.closed.at') FROM decisions d
                      JOIN selected t ON t.id=json_extract(d.context,'$.task_id')
        )
        SELECT t.root FROM selected t JOIN events e ON t.id=e.id
        GROUP BY t.root HAVING MAX(e.at) BETWEEN ? AND ?
        """, ids_json, lower, upper)]
