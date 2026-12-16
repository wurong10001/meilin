#!/usr/bin/env python3
"""thinking_e2e.py —— 用 Python 直连 Edge 的 DevTools 协议，在真页面里验收思考链渲染

用法：
    python3 test/thinking_e2e.py [urlMatch]
    urlMatch 默认 127.0.0.1:8100（本地 dev-server 跑修复版）
    验证线上 HEAD：先起 baseline 服务在 8101，再传 127.0.0.1:8101

前置：Edge 远程调试已转发到 127.0.0.1:9222（与 dsh-go「控制 Edge」插件同一端点）
只接管 window.fetch 注入假 SSE 流，不发真实请求、不耗配额。
"""
import asyncio
import json
import os
import sys
import urllib.request
from pathlib import Path

import websockets

BASE = os.environ.get("CDP_BASE", "http://127.0.0.1:9222")
HERE = Path(__file__).resolve().parent
FIXTURE = (HERE / "fixtures" / "thinking-e2e.js").read_text(encoding="utf-8")
SHOTS = HERE / "shots"
SHOTS.mkdir(exist_ok=True)

MATCH = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8100"

PASS = 0
FAIL = 0
FAILS = []


def ok(cond, name, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ✔ {name}")
    else:
        FAIL += 1
        FAILS.append(name + (f" :: {detail}" if detail else ""))
        print(f"  ✘ {name}" + (f"  → {detail}" if detail else ""))


def list_pages():
    with urllib.request.urlopen(BASE + "/json") as r:
        data = json.loads(r.read())
    return [t for t in data if t.get("type") == "page"]


def pick_page(match):
    pages = list_pages()
    hit = [p for p in pages if match in (p.get("url") or "")]
    if not hit:
        raise SystemExit(
            f"没有 url 含「{match}」的标签页；现有：\n" + "\n".join(p.get("url", "") for p in pages)
        )
    return hit[0]


class CDP:
    def __init__(self, ws_url):
        self._id = 0
        self._pending = {}
        self._url = ws_url
        self.ws = None
        self._loop = asyncio.get_event_loop()

    async def __aenter__(self):
        self.ws = await websockets.connect(self._url)
        self._rx = asyncio.create_task(self._recv())
        return self

    async def __aexit__(self, *exc):
        self._rx.cancel()
        await self.ws.close()

    async def _recv(self):
        try:
            async for raw in self.ws:
                msg = json.loads(raw)
                if "id" in msg and msg["id"] in self._pending:
                    fut = self._pending.pop(msg["id"])
                    if not fut.done():
                        fut.set_result(msg)
        except asyncio.CancelledError:
            pass

    async def send(self, method, params=None):
        self._id += 1
        mid = self._id
        fut = self._loop.create_future()
        self._pending[mid] = fut
        await self.ws.send(json.dumps({"id": mid, "method": method, "params": params or {}}))
        msg = await asyncio.wait_for(fut, timeout=60)
        if "error" in msg:
            raise RuntimeError(f"{method}: {msg['error']}")
        return msg.get("result")

    async def eval(self, expression):
        res = await self.send(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": True},
        )
        if res.get("exceptionDetails"):
            d = res["exceptionDetails"]
            desc = (d.get("exception") or {}).get("description") or d.get("text")
            raise RuntimeError(f"页面异常：{desc}")
        return res.get("result", {}).get("value")

    async def shot(self, path):
        await self.send("Page.enable")
        res = await self.send("Page.captureScreenshot", {"format": "png"})
        Path(path).write_bytes(base64_decode(res["data"]))


def base64_decode(s):
    import base64
    return base64.b64decode(s)


async def run_mode(page, mode):
    print(f"\n—— mode={mode} ——")
    cdp = CDP(page["webSocketDebuggerUrl"])
    async with cdp:
        await cdp.eval(FIXTURE)
        r = await cdp.eval(f"window.__TH_E2E.run('{mode}')")
        return r, cdp


async def main():
    page = pick_page(MATCH)
    print("目标页面：" + page.get("url", ""))

    cdp = CDP(page["webSocketDebuggerUrl"])
    async with cdp:
        await cdp.eval(FIXTURE)

        # 模式 A：独立推理字段（DeepSeek/Kimi/Qwen/OpenRouter 形态）
        a = await cdp.eval("window.__TH_E2E.run('reasoning')")
        live_lens = [s["len"] for s in a["liveSamples"] if s["len"] > 0]
        ok(any(s["label"] == "思考中" for s in a["liveSamples"]), "reasoning：流式期间出现「思考中」标签",
           json.dumps(a["liveSamples"][:5], ensure_ascii=False))
        ok(len(live_lens) >= 3 and max(live_lens) > 20, "reasoning：思考中文本在流式期间变长",
           json.dumps(live_lens, ensure_ascii=False))
        ok(any("/thinking-complete" in b["cls"] and b["label"] == "思考过程" for b in a["after"]["blocks"]),
           "reasoning：结束后切成「思考过程」折叠态")
        ok(any(b["hasBtn"] for b in a["after"]["blocks"]), "reasoning：折叠态有可点的展开按钮")
        ok(any(not b["expanded"] and b["h"] <= 40 for b in a["after"]["blocks"]),
           "reasoning：默认收起（高度很小）", json.dumps([b["h"] for b in a["after"]["blocks"]]))
        await cdp.shot(str(SHOTS / "reasoning-collapsed.png"))
        print("     截图 test/shots/reasoning-collapsed.png")
        ok(a["clickedHeader"] and any(b["expanded"] for b in a["expanded"]["blocks"]),
           "reasoning：点标题能展开")
        ok(any(b["expanded"] and b["len"] > 40 and b["h"] > 40 for b in a["expanded"]["blocks"]),
           "reasoning：展开后能看到完整思考（>40 字、高度 >40px）",
           json.dumps([{"len": b["len"], "h": b["h"]} for b in a["expanded"]["blocks"]]))
        ok(a["after"]["answerLen"] > 10, "reasoning：正文照常渲染")
        await cdp.shot(str(SHOTS / "reasoning-expanded.png"))
        print("     截图 test/shots/reasoning-expanded.png")

        # 模式 B：正文内嵌 <|analysis|> 标记形态
        b = await cdp.eval("window.__TH_E2E.run('inline')")
        b_lens = [s["len"] for s in b["liveSamples"] if s["len"] > 0]
        ok(any(s["label"] == "思考中" for s in b["liveSamples"]), "inline：流式期间出现「思考中」标签")
        ok(len(b_lens) >= 3 and max(b_lens) > 20, "inline：思考中文本在流式期间变长",
           json.dumps(b_lens, ensure_ascii=False))
        ok(any("/thinking-complete" in x["cls"] for x in b["after"]["blocks"]), "inline：结束后切成折叠态")
        ok(any(x["expanded"] and x["len"] > 40 and x["h"] > 40 for x in b["expanded"]["blocks"]),
           "inline：点标题展开能看到全文",
           json.dumps([{"len": x["len"], "h": x["h"]} for x in b["expanded"]["blocks"]]))
        ok(b["after"]["answerLen"] > 10, "inline：正文照常渲染")

        await cdp.eval("window.__TH_E2E.restore()")

    print(f"\n=== thinking_e2e.py @ {MATCH} ===")
    print(f"通过 {PASS} / 失败 {FAIL} / 合计 {PASS + FAIL}")
    if FAILS:
        print("失败项：\n  " + "\n  ".join(FAILS))
    print("RESULT: " + ("FAIL" if FAIL else "PASS"))
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    asyncio.run(main())
