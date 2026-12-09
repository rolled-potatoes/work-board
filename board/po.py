"""Resolve the recorded Paseo PO for project cards without reading run histories."""
import json


def summaries(s, project_id):
    rows = s.rows("""SELECT t.id, t.parent_id, own.id AS own_plan, own.chat_url AS own_url,
                            own.agent_id AS own_agent, own.executor AS own_executor,
                            execution.mode, execution.batch_id,
                            execution.snapshot, parent_plan.id AS parent_plan,
                            parent_plan.chat_url AS parent_url, parent_plan.agent_id AS parent_agent
                     FROM tasks t
                     LEFT JOIN runs own ON own.task_id=t.id AND own.mode='plan'
                     LEFT JOIN tasks parent ON parent.id=t.parent_id AND parent.project_id=t.project_id
                     LEFT JOIN runs parent_plan ON parent_plan.task_id=parent.id
                          AND parent_plan.mode='plan' AND parent_plan.executor='paseo'
                     LEFT JOIN runs execution ON execution.rowid=(
                         SELECT rowid FROM runs WHERE task_id=t.id AND mode!='plan'
                         ORDER BY rowid DESC LIMIT 1
                     ) AND own.id IS NULL AND t.parent_id IS NOT NULL
                     WHERE t.project_id=?""", project_id)
    return {row["id"]: _summary(row) for row in rows}


def _summary(row):
    if row["own_executor"] == "paseo":
        return _destination("own", row["own_url"], row["own_agent"])
    if row["parent_plan"] and row["mode"] == "delegate" and row["batch_id"] is None:
        snapshot = json.loads(row["snapshot"])
        if (isinstance(snapshot, dict) and snapshot.get("reviewer") is None
                and snapshot.get("review_run") == row["parent_plan"]):
            if row["parent_url"]:
                return _destination("parent", row["parent_url"], row["parent_agent"])
    return {"status": "unassigned"}


def _destination(source, url, agent_id):
    if not url or not url.strip():
        return {"status": "pending"}
    return {"status": "recorded", "source": source, "chat_url": url, "agent_id": agent_id}
