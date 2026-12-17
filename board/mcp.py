"""JSON-RPC 2.0, newline-delimited UTF-8 on stdio."""
import json
import sqlite3
import sys

from .api import INTEGERS, OPERATIONS, invoke, schema
from .db import BoardError, dump
from .sessions import USER_ONLY

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
DESCRIPTIONS = {
    "project.modelCatalog": "Read the host models and supported efforts for this project directory.",
    "board.modelPolicy": "Read the shared board policy revision and grade and role candidates, default first.",
    "board.modelCatalog": "Read the settings host model and effort catalog.",
    "project.modelPolicy": "Read the shared board policy for an existing project.",
    "board.editModels": "Save one board-wide model policy cell. Candidate format is provider/model@effort, default first.",
    "task.chooseModel": "Assigned PO: choose a permitted combination and reason for planning, worker, batch, review or batchReview.",
    "run.replaceModel": "Explicitly replace a host-refused assignment with an allowed combination and a new request ID.",
    "run.assignPlan": "Secretary: assign a graded planning turn or request grading. Pass your conversation address and scope.",
    "run.continuePlan": "Assigned PO: schedule the planning turn after grading and choosing the planning combination.",
    "project.list": "List local projects.", "project.show": "Read project and execution directory.",
    "project.archive": "Archive the project and pause pending deliveries.",
    "project.restore": "Restore the project and resume pending deliveries.",
    "project.create": "Create a project in an existing absolute directory.",
    "project.delete": "Delete the project, its cards and board execution history.",
    "project.edit": "Edit project name, project directory or work directories for future runs.",
    "board.kanban": "보드 기간에 해당하는 상위 카드와 상세용 전체 카드 조회",
    "board.counts": "활성 프로젝트의 완료되지 않은 상위 카드를 상태별 개수로 조회",
    "task.cleanupRetry": "실패한 완료 정리 자원을 다시 대기열에 등록",
    "task.list": "Read the project's board.", "task.show": "Read card, children, revision and run history.",
    "task.create": "Create a card or split a card using parent_id.",
    "task.cleanupPreview": "List linked Git worktrees referenced by completed card results and their shared cards.",
    "task.cleanup": "Archive completed card sessions and remove only selected linked worktrees.",
    "task.delete": "Delete the card, its children and their board execution history.",
    "task.edit": "Save card fields. Pass expected_revision to detect concurrent edits.",
    "task.depend": "Replace the list of predecessor IDs on a card.",
    "task.ready": "Mark a planned card ready for execution.",
    "task.assign": "Reserve a card for a person, or release the reservation.",
    "task.attach": "Main session: take this card. Pass your own paseo://h/HOST/agent/AGENT address. Starts progress without a PO, grade or model choice.",
    "task.handoff": "Replace a stopped main session (from_chat_url) with a new one. Check that the old session stopped first. Unfinished questions and answers follow the card.",
    "task.report": "Main session: add a short report when a playbook step ends, work is blocked, or work ends. step is like '3/11 작업 분할'. A hold in the reply means the user paused this card.",
    "run.start": "Explicitly start or resume planning, manual work, individual delegation or a batch.",
    "run.show": "Read a pinned execution, conversation, results and delivery status.",
    "run.list": "Read this card's execution history.", "run.submit": "Submit the assigned result and evidence.",
    "run.review": ("Accept with verification evidence or reject with a reason, as delegator. If the card changed after the run "
                   "started and you reviewed the result against the current card, pass that revision as reviewed_revision."),
    "run.reworkChildren": "After a user revision decision, reopen specified children and their consumers before the next execution.",
    "run.requestCompletion": "PO: request a decision for the accepted root run ID. Set kind to development with ordered Git targets, or result. Use prior_decision for a matching existing decision.",
    "run.verifyCompletion": "PO: re-read each agreed target for this decision ID. Supply ordered PR URLs for PR creation decisions. Check completed_at and error.",
    "decision.resume": "User: reopen a held completion decision by its ID.",
    "run.resume": "Wake delivery for an existing run, retaining its IDs.",
    "decision.register": "PO: record a question that needs user approval. Use impact for the short summary and recommendation for the choice and its reason. In optional multiline detail, record the case, why now, current behavior, proposed change, results in options order, scope and exceptions. Reuse request_id with the same inputs on retry.",
    "decision.list": "List questions and their saved decisions across the board.",
    "decision.answer": "Save exactly one registered choice or a nonblank answer.",
    "decision.retry": "Resend the saved answer to its original PO conversation.",
}


def integers(args):
    """A session keeps the tool list it read at start. Accept revision numbers it sends as digit strings."""
    if not isinstance(args, dict):
        return args
    return {k: int(v) if k in INTEGERS and isinstance(v, str) and v.isascii() and v.isdigit() and v[0] != "0" else v
            for k, v in args.items()}


def response(request, s, actor):
    def error(code, message):
        return {"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}
    id = request.get("id") if isinstance(request, dict) else None
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
        return error(-32600, "Invalid request")
    if "id" not in request:
        return None
    method = request["method"]
    params = request.get("params", {})
    if not isinstance(params, dict):
        return error(-32602, "Invalid params")
    if method == "initialize":
        version = params.get("protocolVersion")
        result = {"protocolVersion": version if version in VERSIONS else VERSIONS[0],
                  "capabilities": {"tools": {}}, "serverInfo": {"name": "workboard", "version": "1.0.0"}}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": [{"name": n.replace(".", "_"), "description": DESCRIPTIONS[n],
                             "inputSchema": schema(n)} for n in OPERATIONS if n not in USER_ONLY]}
    elif method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str) or name.replace("_", ".") not in OPERATIONS.keys() - USER_ONLY:
            return error(-32602, "Unknown tool")
        try:
            value = invoke(s, name.replace("_", "."), integers(params.get("arguments", {})), actor=actor)
            result = {"content": [{"type": "text", "text": dump(value)}]}
        except (BoardError, OSError, sqlite3.Error) as e:
            result = {"isError": True, "content": [{"type": "text", "text": str(e)}]}
    else:
        return error(-32601, "Method not found")
    return {"jsonrpc": "2.0", "id": id, "result": result}


def serve(s, actor=None):
    for line in sys.stdin:
        try:
            reply = response(json.loads(line), s, actor)
        except ValueError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        if reply is not None:
            print(dump(reply), flush=True)
