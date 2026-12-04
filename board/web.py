"""Loopback-only UI and JSON transport for the board operation catalog."""
import json
import sqlite3
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from .api import invoke
from .db import BoardError, Store, dump
from .worker import wake_worker

ASSETS = {"/": ("index.html", "text/html"), "/board.css": ("board.css", "text/css"),
          "/board.js": ("board.js", "text/javascript")}
STATIC = Path(__file__).resolve().parents[1] / "web"


class Handler(BaseHTTPRequestHandler):
    def send(self, code, data, mime="application/json"):
        if mime == "application/json":
            data = dump(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(data)

    def local(self):
        port = self.server.server_port
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if port == 80:
            hosts.update(("localhost", "127.0.0.1"))
        host = self.headers.get("Host")
        if host not in hosts or self.headers.get("Origin", "http://" + host) != "http://" + host:
            self.send(403, {"error": {"code": "forbidden", "message": "로컬 보드에서 요청하세요."}})
            return False
        return True

    def do_GET(self):
        if not self.local():
            return
        asset = ASSETS.get(urlsplit(self.path).path)
        if not asset:
            self.send(404, {"error": {"code": "not_found", "message": "페이지를 찾을 수 없습니다."}})
            return
        self.send(200, (STATIC / asset[0]).read_bytes(), asset[1])

    def do_POST(self):
        if not self.local():
            return
        if self.path != "/api":
            self.send(404, {"error": {"code": "not_found", "message": "주소를 확인하세요."}})
            return
        if self.headers.get_content_type() != "application/json":
            self.send(415, {"error": {"code": "invalid", "message": "JSON 요청이 필요합니다."}})
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 2 * 1024 * 1024:
                raise BoardError("요청 크기가 잘못되었습니다.")
            q = json.loads(self.rfile.read(size))
            if not isinstance(q, dict):
                raise BoardError("객체 형식이 필요합니다.")
            with Store(self.server.db_path) as s:
                result = invoke(s, q.get("op"), q.get("args", {}))
            self.send(200, result)
        except (ValueError, OSError, sqlite3.Error) as e:
            code = getattr(e, "code", "invalid")
            status = {"not_found": 404, "forbidden": 403, "conflict": 409, "stale_revision": 409}.get(code, 400)
            self.send(status, {"error": {"code": code, "message": str(e)}})

    def log_message(self, *_):
        pass


def serve(s, port):
    if not 0 <= port <= 65535:
        raise BoardError("포트는 0부터 65535까지 지정할 수 있습니다.")
    wake_worker(s)
    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as http:
        http.db_path = s.path
        print(f"http://127.0.0.1:{http.server_port}", flush=True)
        http.serve_forever()
