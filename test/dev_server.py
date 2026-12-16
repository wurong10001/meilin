#!/usr/bin/env python3
"""dev_server.py —— 本地起 meilin 前端，/api 透到线上 Worker，便于在真浏览器里验改动

用法：
    python3 test/dev_server.py [静态目录=../public] [端口=8100] [上游=https://meilin.wurong.dpdns.org]

只依赖标准库。/api/* 请求会转发到线上 Worker（本地没有服务端 Key，免费模型要靠它）。
"""
import json
import mimetypes
import os
import sys
import urllib.request
import urllib.error
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse

HERE = Path(__file__).resolve().parent
STATIC_DIR = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else (HERE.parent / "public")
PORT = int(sys.argv[2]) if len(sys.argv) > 2 else 8100
UPSTREAM = (sys.argv[3] if len(sys.argv) > 3 else "https://meilin.wurong.dpdns.org").rstrip("/")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        # 只记 4xx/5xx，安静点
        if args and len(args) > 1 and isinstance(args[1], str) and args[1][0] in "45":
            super().log_message(fmt, *args)

    def _send(self, code, body=b"", ctype="text/plain; charset=utf-8"):
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("cache-control", "no-store")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _proxy(self, path):
        # 透传线上 Worker
        length = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {}
        for k in ("content-type", "authorization"):
            v = self.headers.get(k)
            if v:
                headers[k] = v
        req = urllib.request.Request(
            UPSTREAM + path,
            data=body,
            headers=headers,
            method=self.command,
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as up:
                payload = up.read()
                ctype = up.headers.get("content-type", "application/json")
                self._send(up.status, payload, ctype)
        except urllib.error.HTTPError as e:
            self._send(e.code, e.read(), "application/json")
        except Exception as e:
            self._send(502, json.dumps({"error": {"message": f"上游失败：{e}"}}).encode(), "application/json")

    def _static(self, path):
        rel = path.lstrip("/")
        if rel == "":
            rel = "index.html"
        # 防目录穿越
        file = (STATIC_DIR / rel).resolve()
        if not str(file).startswith(str(STATIC_DIR)):
            self._send(403, b"forbidden")
            return
        if not file.is_file():
            self._send(404, f"404 {path}".encode())
            return
        data = file.read_bytes()
        ctype = MIME.get(file.suffix.lower()) or mimetypes.guess_type(str(file))[0] or "application/octet-stream"
        self._send(200, data, ctype)

    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith("/api/"):
            self._proxy(path + ("?" + urlparse(self.path).query if urlparse(self.path).query else ""))
        else:
            self._static(path)

    def do_POST(self):
        path = urlparse(self.path).path
        if path.startswith("/api/"):
            self._proxy(path + ("?" + urlparse(self.path).query if urlparse(self.path).query else ""))
        else:
            self._send(405, b"method not allowed")


def main():
    print(f"静态目录: {STATIC_DIR}")
    print(f"上游 API: {UPSTREAM}")
    print(f"本地地址: http://127.0.0.1:{PORT}")
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
