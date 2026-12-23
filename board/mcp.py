"""JSON-RPC 2.0, newline-delimited UTF-8 on stdio."""
import json
import sqlite3
import sys

from .api import INTEGERS, OPERATIONS, invoke, schema
from .db import BoardError, dump
from .sessions import USER_ONLY

VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
DESCRIPTIONS = {
    "board.kanban": "보드 기간에 해당하는 상위 카드와 상세용 전체 카드 조회",
    "board.counts": "활성 프로젝트의 완료되지 않은 상위 카드를 상태별 개수로 조회",
    "board.chats": "대화와 그 대화가 속한 카드의 연결을 조회. 현재 메인 세션, 이전 세션, 질문한 세션 포함",
    "board.modelPolicy": "Read the recommended models per grade, default first.",
    "board.modelCatalog": "Read the models and efforts this host supports.",
    "board.editModels": "Save the recommended models of one grade as provider/model@effort, default first.",
    "project.list": "List local projects.", "project.show": "Read project and its folders.",
    "project.create": "Create a project in an existing absolute directory.",
    "project.edit": "Edit project name, project directory or work directories.",
    "project.archive": "Hide the project from the board.", "project.restore": "Show an archived project again.",
    "project.delete": "Delete the project, its cards and their history.",
    "task.list": "Read the project's cards.",
    "task.show": "Read card, children, main session, reports, questions and results of earlier runs.",
    "task.create": "Create a card or split a card using parent_id.",
    "task.edit": "Save card fields. Pass expected_revision to detect concurrent edits.",
    "task.depend": "Replace the list of predecessor IDs on a card that has not started.",
    "task.delete": "Delete the card, its children and their history.",
    "task.attach": "Main session: take this card. Pass your own paseo://h/HOST/agent/AGENT address.",
    "task.handoff": "Replace a stopped main session (from_chat_url) with a new one. Check that the old session stopped first. Unfinished questions and answers follow the card.",
    "task.report": "Main session: add a short report when a playbook step ends, work is blocked, or work ends. step is like '3/11 작업 분할'. A hold in the reply means the user paused this card.",
    "decision.register": "Main session: ask the user to decide. Use impact for the short summary and recommendation for the choice and its reason. In optional multiline detail, record the case, why now, current behavior, proposed change, results in options order, scope and exceptions. Reuse request_id with the same inputs on retry.",
    "decision.list": "List questions and their saved decisions across the board.",
    "decision.answer": "Save exactly one registered choice or a nonblank answer.",
    "decision.retry": "Resend the saved answer to the session that asked.",
    "decision.close": "Close a question without sending anything to the session that asked, with a reason such as '채팅에서 답함' or '작업 폐기'. Pass answer to record what the user said in the chat. Also stops an answer that has not reached the session.",
}


def integers(args):
    """A session keeps the tool list it read at start. Accept revision numbers it sends as digit strings."""
    if not isinstance(args, dict):
        return args
    return {k: int(v) if k in INTEGERS and isinstance(v, str) and v.isascii() and v.isdigit() and v[0] != "0" else v
            for k, v in args.items()}


def response(request, s, earlier_run=None):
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
            value = invoke(s, name.replace("_", "."), integers(params.get("arguments", {})), earlier_run=earlier_run)
            result = {"content": [{"type": "text", "text": dump(value)}]}
        except (BoardError, OSError, sqlite3.Error) as e:
            result = {"isError": True, "content": [{"type": "text", "text": str(e)}]}
    else:
        return error(-32601, "Method not found")
    return {"jsonrpc": "2.0", "id": id, "result": result}


def serve(s, earlier_run=None):
    for line in sys.stdin:
        try:
            reply = response(json.loads(line), s, earlier_run)
        except ValueError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        if reply is not None:
            print(dump(reply), flush=True)
