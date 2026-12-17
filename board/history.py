"""Read-only results of runs that earlier builds executed."""
import json


def runs(s, task_id):
    return [{**row, "links": json.loads(row["links"])} for row in s.rows(
        """SELECT id,mode,state,chat_url,agent_id,result,evidence,links,review_note,created_at
           FROM runs WHERE task_id=? ORDER BY rowid DESC""", task_id)]


def questions(s, task_id):
    from .decisions import record
    return [record(row) for row in s.rows(
        "SELECT * FROM decisions WHERE json_extract(context,'$.task_id')=? ORDER BY rowid DESC", task_id)]


def completion(s, task_id):
    """Where and when an earlier build confirmed that the reviewed change was merged."""
    row = s.one("""SELECT c.completed_at,c.pr_urls,c.proof FROM completion_reviews c JOIN runs r ON r.id=c.run_id
                   WHERE r.task_id=? ORDER BY r.rowid DESC LIMIT 1""", task_id)
    return row and {"completed_at": row["completed_at"], "pr_urls": json.loads(row["pr_urls"] or "[]"),
                    "proof": json.loads(row["proof"]) if row["proof"] else None}
