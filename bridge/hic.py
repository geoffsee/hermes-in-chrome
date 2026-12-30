#!/usr/bin/env python3
"""Hermes in Chrome - local command bridge (Python stdlib only).

Topology
    agent (this CLI)  --POST /cmd-->  bridge  --GET /next (long-poll)-->  extension
    agent             <--result----  bridge  <--POST /result-------------  extension

The extension is the client: it long-polls, executes the command inside your real
browser profile, and posts the result back. Nothing listens on a public interface;
the socket is bound to 127.0.0.1 and every call needs the token in ~/.hermes/browser-bridge/token.

Usage
    python3 hic.py                      # run the bridge (foreground)
    python3 hic.py health               # bridge + extension liveness
    python3 hic.py '{"op":"tabs"}'      # send an op
    python3 hic.py eval document.title
    python3 hic.py shot                 # -> PNG path on disk
"""
from __future__ import annotations

import base64
import collections
import itertools
import json
import os
import re
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HIC_DIR = Path(os.environ.get("HIC_DIR", str(Path.home() / ".hermes" / "browser-bridge")))
SHOTS = HIC_DIR / "shots"
AUDIT = HIC_DIR / "audit.jsonl"
TOKEN_FILE = HIC_DIR / "token"
PORT = int(os.environ.get("HIC_PORT", "8787"))
HOST = "127.0.0.1"

# Command execution limits and retries (see README "Bridge behaviour").
RATE_PER_MIN = float(os.environ.get("HIC_RATE_PER_MIN", "0") or 0)  # 0 = unlimited
MAX_RETRIES = int(os.environ.get("HIC_RETRIES", "2") or 0)
STALE_HANDOUT_S = float(os.environ.get("HIC_STALE_HANDOUT", "120") or 120)


def _token() -> str:
    HIC_DIR.mkdir(parents=True, exist_ok=True)
    SHOTS.mkdir(exist_ok=True)
    if not TOKEN_FILE.exists():
        TOKEN_FILE.write_text(secrets.token_urlsafe(24) + "\n")
        os.chmod(TOKEN_FILE, 0o600)
    return TOKEN_FILE.read_text().strip()


TOKEN = _token()

# Commands are queued per lane: a lane is one tab (tab:<id>) or the shared
# "default" lane for commands without a tabId. One command per lane is in flight
# at a time; different lanes dispatch concurrently to the extension's pollers.
_pending: collections.deque[dict] = collections.deque()
_busy_lane: dict[str, int] = {}  # lane -> rid currently executing
_rid_lane: dict[int, str] = {}  # rid -> lane (until the result frees it)
_handout_ts: dict[int, float] = {}  # rid -> monotonic time it was dispatched
_results: dict[int, dict] = {}
_waiters: dict[int, threading.Event] = {}
_cancelled: set[int] = set()
_cond = threading.Condition()
_ids = itertools.count(1)
_stats = {
    "started": time.time(),
    "last_poll": 0.0,
    "last_result": 0.0,
    "commands_run": 0,
    "retries": 0,
    "rate_limited": 0,
    "last_error": None,
}
_audit_lock = threading.Lock()

# Automatic retries: only for read-only ops whose re-execution cannot duplicate
# a side effect, and only on transport-class failures.
RECOVERABLE = re.compile(
    r"extension timeout|execution context|context was destroyed|frame (was )?detached"
    r"|target closed|another debugger|message port|worker (re)?start|network error"
    r"|failed to fetch|backend connection|no answer from extension",
    re.I,
)
IDEMPOTENT_OPS = {
    "ping", "tabs", "active", "windows", "text", "html", "find", "waitFor",
    "snapshot", "shot", "pdf", "network", "console", "frames", "dialogs",
    "waitUrl", "guard", "fingerprint", "perf", "debugger",
}


def retryable(cmd: dict, res: dict) -> bool:
    if cmd.get("retry") is False:
        return False
    op = str(cmd.get("op", ""))
    whitelisted = op in IDEMPOTENT_OPS or (
        op in {"cookies", "storage"} and str(cmd.get("action", "get")).lower() == "get"
    )
    if not whitelisted and cmd.get("retry") is not True:
        return False
    if res.get("ok"):
        return False
    return bool(RECOVERABLE.search(str(res.get("error", ""))))


def audit(record: dict) -> None:
    """Append one command outcome to audit.jsonl. Never let logging break a call."""
    line = json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), **record}, default=str)
    try:
        with _audit_lock, AUDIT.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


def _summarize(value, depth: int = 0):
    """Compact, bounded shape of params/results for the audit log."""
    if isinstance(value, str):
        return value if len(value) <= 160 else {"len": len(value), "head": value[:120]}
    if isinstance(value, (int, float, bool)) or value is None:
        return value
    if isinstance(value, dict):
        if depth >= 2:
            return {"_keys": list(value)[:12]}
        out = {}
        for key, val in list(value.items())[:14]:
            if key in {"dataUrl", "profile", "body"} and isinstance(val, str):
                out[key] = {"_bytes": len(val)}
            else:
                out[key] = _summarize(val, depth + 1)
        return out
    if isinstance(value, (list, tuple)):
        if depth >= 2:
            return {"_len": len(value)}
        head = [_summarize(v, depth + 1) for v in list(value)[:8]]
        if len(value) > 8:
            head.append({"_more": len(value) - 8})
        return head
    return str(value)[:120]


def audit_cmd(rid: int, cmd: dict, res: dict, attempt: int, lane: str) -> None:
    params = {k: v for k, v in cmd.items() if k not in {"id", "code", "expression"}}
    if "code" in cmd:
        params["code"] = _summarize(str(cmd.get("code")))
    if "expression" in cmd:
        params["expression"] = _summarize(str(cmd.get("expression")))
    record = {
        "id": rid,
        "op": cmd.get("op"),
        "ok": bool(res.get("ok")),
        "ms": res.get("ms"),
        "attempt": attempt,
        "lane": lane,
        "params": _summarize(params),
    }
    if res.get("ok"):
        record["result"] = _summarize(res.get("result"))
    else:
        record["error"] = res.get("error")
    audit(record)


def health() -> dict:
    now = time.time()
    last_poll = _stats["last_poll"]
    with _cond:
        return {
            "ok": True,
            "port": PORT,
            "token_file": str(TOKEN_FILE),
            "audit_log": str(AUDIT),
            "extension_polled_within_60s": bool(last_poll and now - last_poll < 60),
            "seconds_since_poll": None if not last_poll else round(now - last_poll, 1),
            "commands_run": _stats["commands_run"],
            "retries": _stats["retries"],
            "rate_limited": _stats["rate_limited"],
            "last_error": _stats["last_error"],
            "queue_depth": len(_pending),
            "inflight": dict(_busy_lane),
            "lanes": sorted({_rid_lane[r] for r in _rid_lane}),
            "rate_per_min": RATE_PER_MIN or None,
            "max_retries": MAX_RETRIES,
        }


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):  # keep the console clean
        pass

    def _headers(self, code: int, length: int, ctype: str = "application/json") -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "content-type,x-hic-token")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def _json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self._headers(code, len(body))
        self.wfile.write(body)

    def _empty(self, code: int) -> None:
        self._headers(code, 0)

    def _authed(self) -> bool:
        return self.headers.get("x-hic-token", "") == TOKEN

    def do_OPTIONS(self) -> None:
        self._empty(204)

    def do_GET(self) -> None:
        url = urlparse(self.path)
        query = parse_qs(url.query)

        if url.path == "/health":
            self._json(200, health())
            return

        if url.path == "/next":
            if not self._authed():
                self._json(401, {"error": "bad or missing x-hic-token"})
                return
            try:
                wait = min(float(query.get("wait", ["25"])[0]), 50.0)
            except ValueError:
                wait = 25.0
            _stats["last_poll"] = time.time()
            deadline = time.monotonic() + wait
            entry = None
            with _cond:
                while entry is None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    entry = self._take_dispatchable()
                    if entry is None:
                        _cond.wait(min(remaining, 1.0))
            if entry is None:
                self._empty(204)
                return
            try:
                self._json(200, {"id": entry["id"], **entry["cmd"]})
            except (BrokenPipeError, ConnectionResetError, OSError):
                # The handout never reached the poller: give the command back so
                # the lane is not wedged until the stale sweep.
                with _cond:
                    rid = entry["id"]
                    lane = _rid_lane.pop(rid, None)
                    _handout_ts.pop(rid, None)
                    if lane and _busy_lane.get(lane) == rid:
                        del _busy_lane[lane]
                    _pending.appendleft(entry)
                    _cond.notify_all()
            return

        self._json(404, {"error": "not found"})

    @staticmethod
    def _take_dispatchable() -> dict | None:
        """Pop the first queued command whose lane is free (caller holds _cond)."""
        now = time.monotonic()
        # A client that vanished after handout must not wedge its lane forever.
        for rid, ts in list(_handout_ts.items()):
            if now - ts > STALE_HANDOUT_S:
                lane = _rid_lane.get(rid)
                if lane and _busy_lane.get(lane) == rid:
                    del _busy_lane[lane]
                _rid_lane.pop(rid, None)
                _handout_ts.pop(rid, None)
                _results.pop(rid, None)
        i = 0
        while i < len(_pending):
            entry = _pending[i]
            if entry["id"] in _cancelled:
                _cancelled.discard(entry["id"])
                _rid_lane.pop(entry["id"], None)
                del _pending[i]
                continue  # caller already gave up; do not run stale commands
            if entry["lane"] in _busy_lane:
                i += 1  # same tab is still running a command; try later lanes
                continue
            del _pending[i]
            _busy_lane[entry["lane"]] = entry["id"]
            _rid_lane[entry["id"]] = entry["lane"]
            _handout_ts[entry["id"]] = now
            return entry
        return None

    def do_POST(self) -> None:
        url = urlparse(self.path)
        length = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self._json(400, {"error": "bad json"})
            return

        if not self._authed():
            self._json(401, {"error": "bad or missing x-hic-token"})
            return

        if url.path == "/result":
            rid = body.get("id")
            with _cond:
                _results[rid] = body
                _stats["last_result"] = time.time()
                _stats["commands_run"] += 1
                waiter = _waiters.get(rid)
                lane = _rid_lane.get(rid)
                if lane and _busy_lane.get(lane) == rid:
                    del _busy_lane[lane]
                _handout_ts.pop(rid, None)
                _cond.notify_all()
            if waiter:
                waiter.set()
            self._json(200, {"ok": True})
            return

        if url.path == "/cmd":
            self._dispatch(body)
            return

        self._json(404, {"error": "not found"})

    def _dispatch(self, body: dict) -> None:
        cmd = body.get("cmd") or {}
        if not isinstance(cmd, dict) or "op" not in cmd:
            self._json(400, {"error": "body needs {'cmd': {'op': ...}}; see README"})
            return
        try:
            timeout = float(body.get("timeout", 30))
        except (TypeError, ValueError):
            timeout = 30.0

        allowed, retry_after = rate_allow()
        if not allowed:
            _stats["rate_limited"] += 1
            audit({"id": None, "op": cmd.get("op"), "ok": False, "error": "rate limited"})
            self.send_response(429)
            body_bytes = json.dumps(
                {
                    "ok": False,
                    "error": f"rate limit exceeded ({RATE_PER_MIN:g}/min); retry in {retry_after:.1f}s",
                }
            ).encode()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body_bytes)))
            self.send_header("Retry-After", str(int(retry_after) + 1))
            self.end_headers()
            self.wfile.write(body_bytes)
            return

        rid = next(_ids)
        tab_id = cmd.get("tabId")
        lane = f"tab:{tab_id}" if tab_id is not None else "default"
        deadline = time.monotonic() + timeout
        attempts = 0
        while True:
            attempts += 1
            waiter = threading.Event()
            with _cond:
                _waiters[rid] = waiter
                _rid_lane[rid] = lane
                _pending.append({"id": rid, "lane": lane, "cmd": cmd})
                _cond.notify_all()

            remaining = deadline - time.monotonic()
            if remaining <= 0 or not waiter.wait(remaining):
                with _cond:
                    _waiters.pop(rid, None)
                    _results.pop(rid, None)
                    handed_out = rid in _handout_ts
                    if handed_out:
                        # The extension may still be executing it: keep the lane
                        # busy so the next command cannot overlap. The late
                        # result or the stale sweep will release it.
                        pass
                    else:
                        _cancelled.add(rid)  # never hand it out now
                        _rid_lane.pop(rid, None)
                _stats["last_error"] = f"{cmd.get('op')}: no answer from extension"
                audit_cmd(
                    rid,
                    cmd,
                    {"ok": False, "error": "extension timeout"},
                    attempts,
                    lane,
                )
                self._json(
                    504,
                    {
                        "id": rid,
                        "ok": False,
                        "error": "extension did not answer - is it loaded, enabled, and configured with the token?",
                        "health": health(),
                    },
                )
                return

            with _cond:
                res = _results.pop(rid, None) or {}
                _waiters.pop(rid, None)
                _rid_lane.pop(rid, None)

            if retryable(cmd, res) and attempts <= MAX_RETRIES and time.monotonic() < deadline - 1:
                _stats["retries"] += 1
                audit(
                    {
                        "id": rid,
                        "op": cmd.get("op"),
                        "ok": False,
                        "retry_attempt": attempts + 1,
                        "error": res.get("error"),
                    }
                )
                time.sleep(0.25 * attempts)
                continue

            break

        # Binary payloads come back as data URLs; park them on disk instead of in the log.
        result = res.get("result")
        if isinstance(result, dict):
            data_url = result.get("dataUrl")
            if isinstance(data_url, str) and ";base64," in data_url:
                head, b64 = data_url.split(",", 1)
                blob = base64.b64decode(b64)
                if head.startswith("data:image/png"):
                    path = SHOTS / f"shot-{rid}.png"
                elif head.startswith("data:application/pdf"):
                    path = SHOTS / f"page-{rid}.pdf"
                else:
                    path = SHOTS / f"blob-{rid}.bin"
                path.write_bytes(blob)
                res["result"] = {"path": str(path), "bytes": len(blob), "mime": head[5 : head.index(";")]}

        if not res.get("ok"):
            _stats["last_error"] = f"{cmd.get('op')}: {res.get('error')}"
        audit_cmd(rid, cmd, res, attempts, lane)

        self._json(200, {"id": rid, **res})


def rate_allow() -> tuple[bool, float]:
    """Token bucket over RATE_PER_MIN commands. (True, 0) when allowed."""
    if RATE_PER_MIN <= 0:
        return True, 0.0
    global _rate_tokens, _rate_last
    now = time.monotonic()
    with _rate_lock:
        elapsed = now - _rate_last
        _rate_last = now
        _rate_tokens = min(RATE_PER_MIN, _rate_tokens + elapsed * RATE_PER_MIN / 60.0)
        if _rate_tokens >= 1.0:
            _rate_tokens -= 1.0
            return True, 0.0
        wait_s = (1.0 - _rate_tokens) * 60.0 / RATE_PER_MIN
    return False, wait_s


_rate_lock = threading.Lock()
_rate_tokens = RATE_PER_MIN
_rate_last = time.monotonic()


# --------------------------------------------------------------------------- client


def call(cmd: dict, timeout: float = 30.0) -> dict:
    """Send one op to the bridge and block for its result."""
    body = json.dumps({"cmd": cmd, "timeout": timeout}).encode()
    req = urllib.request.Request(
        f"http://{HOST}:{PORT}/cmd",
        data=body,
        headers={"content-type": "application/json", "x-hic-token": TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout + 10) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        return json.loads(exc.read() or b"{}")
    except urllib.error.URLError as exc:
        return {"ok": False, "error": f"bridge not reachable on {HOST}:{PORT} ({exc.reason})"}


def cli(argv: list[str]) -> int:
    if not argv:
        return serve()

    head = argv[0]
    if head in {"serve", "start"}:
        return serve()
    if head == "health":
        try:
            with urllib.request.urlopen(f"http://{HOST}:{PORT}/health", timeout=5) as resp:
                print(json.dumps(json.loads(resp.read()), indent=2))
            return 0
        except urllib.error.URLError as exc:
            print(f"bridge not reachable on {HOST}:{PORT} ({exc.reason})")
            return 1
    if head == "token":
        print(TOKEN)
        return 0

    if head.startswith("{"):
        cmd = json.loads(head)
    elif head in {"eval", "click", "fill", "text", "html", "navigate", "open"}:
        arg = " ".join(argv[1:])
        cmd = {"op": head, "code": arg} if head == "eval" else {"op": head, "selector": arg}
        if head in {"navigate", "open"}:
            cmd = {"op": head, "url": arg}
        elif head == "fill":
            cmd = {"op": "fill", "selector": argv[1], "text": " ".join(argv[2:])}
    elif head in {"tabs", "active", "ping", "shot"}:
        cmd = {"op": head}
    else:
        print(__doc__)
        return 2

    heavy = {"shot", "waitFor", "cdp", "pdf", "network", "waitUrl", "perf", "guard", "intercept"}
    out = call(cmd, timeout=60.0 if cmd["op"] in heavy else 30.0)
    print(json.dumps(out, indent=2)[:20000])
    return 0 if out.get("ok") else 1


def serve() -> int:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"hermes-in-chrome bridge on http://{HOST}:{PORT}")
    print(f"token file: {TOKEN_FILE}")
    print("paste the token into the extension's options page, then leave this running.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped")
    return 0


if __name__ == "__main__":
    sys.exit(cli(sys.argv[1:]))
