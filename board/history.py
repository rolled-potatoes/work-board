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
