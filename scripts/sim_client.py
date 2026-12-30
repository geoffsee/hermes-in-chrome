#!/usr/bin/env python3
"""Stand-in for the extension, used to prove the bridge protocol without a browser.

Polls /next exactly like background.js, runs a stub for each op, posts /result.
Run this to validate the bridge; the real extension speaks the same protocol.

Every stub result carries ``sim: true`` so a caller can tell a simulated answer
from a real browser answer when both pollers are attached at once.
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8787"
TOKEN = open("/Users/meta-g/.hermes/browser-bridge/token").read().strip()
VERSION = "0.1.0-sim"


def _point(cmd):
    return {"x": 120, "y": 90}


def _stub_click(cmd):
    return {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "clicked": True,
        "via": "cdp",
        "point": _point(cmd),
        "selector": cmd.get("selector") or f"[{cmd.get('by')}={cmd.get('value')}]",
        "frame": cmd.get("frame"),
    }


def _stub_press(cmd):
    keys = cmd.get("keys") if isinstance(cmd.get("keys"), list) else [cmd.get("key")]
    return {"sim": True, "tabId": cmd.get("tabId"), "pressed": [k for k in keys if k], "modifiers": 0}


def _stub_type(cmd):
    text = str(cmd.get("text", ""))
    return {"sim": True, "tabId": cmd.get("tabId"), "typed": len(text), "via": "insertText"}


def _stub_upload(cmd):
    files = cmd.get("files") or []
    if isinstance(files, str):
        files = [files]
    return {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "files": files,
        "selector": cmd.get("selector"),
        "backendNodeId": 900,
    }


def _stub_downloads(cmd):
    configure = "dir" in cmd or "allow" in cmd
    return {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "configured": configure,
        "dir": cmd.get("dir"),
        "allow": cmd.get("allow", True),
        "count": 0,
        "items": [],
    }


def _stub_find(cmd):
    hit = {
        "tag": "button",
        "text": str(cmd.get("value", "")),
        "role": "button",
        "name": str(cmd.get("value", "")),
        "rect": {"x": 24, "y": 60, "width": 80, "height": 30},
        "visible": True,
        "selector": "#stub-button",
    }
    return {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "by": cmd.get("by", "text"),
        "value": cmd.get("value"),
        "count": 1,
        "hits": [hit],
        "frame": cmd.get("frame"),
    }


def _stub_dialog(cmd):
    accept = cmd.get("accept", True)
    return {"sim": True, "handled": "accepted" if accept else "dismissed", "message": "sim dialog"}


def _stub_dialogs(cmd):
    return {"sim": True, "open": [], "log": []}


def _stub_navigate(cmd):
    return {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "url": cmd.get("url"),
        "loaded": cmd.get("wait") is not False,
        "how": "loadEventFired",
    }


SIM = {
    "ping": lambda cmd: {"sim": True, "version": VERSION, "name": "Hermes in Chrome (sim)"},
    "reload": lambda cmd: {"sim": True, "reloading": True},
    "tabs": lambda cmd: [{"id": 1, "title": "Simulated tab", "url": "about:blank", "sim": True}],
    "active": lambda cmd: {"sim": True, "id": 1, "title": "Simulated tab", "url": "about:blank"},
    "open": lambda cmd: {"sim": True, "tabId": 2, "url": cmd.get("url")},
    "close": lambda cmd: {"sim": True, "closed": cmd.get("tabId", 2)},
    "activate": lambda cmd: {"sim": True, "activated": cmd.get("tabId", 1)},
    "eval": lambda cmd: {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "value": f"sim:{cmd.get('code', cmd.get('expression', ''))}",
        "frame": cmd.get("frame"),
    },
    "cdp": lambda cmd: {"sim": True, "reply": {"method": cmd.get("method"), "sim": True}},
    "navigate": _stub_navigate,
    "click": _stub_click,
    "dblclick": lambda cmd: {**_stub_click(cmd), "clicks": 2},
    "hover": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "hovered": True, "point": _point(cmd)},
    "press": _stub_press,
    "type": _stub_type,
    "fill": lambda cmd: {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "value": str(cmd.get("text", "")),
        "selector": cmd.get("selector"),
        "via": "trusted",
    },
    "text": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "text": "sim text"},
    "html": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "html": "<p>sim</p>"},
    "waitFor": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "found": True},
    "shot": lambda cmd: {
        "sim": True,
        # 1x1 transparent PNG
        "dataUrl": (
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4"
            "nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="
        ),
    },
    "find": _stub_find,
    "upload": _stub_upload,
    "downloads": _stub_downloads,
    "dialog": _stub_dialog,
    "dialogs": _stub_dialogs,
    "network": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "url": "http://127.0.0.1/sim", "status": 200},
    "cookies": lambda cmd: {"sim": True, "action": cmd.get("action", "get"), "count": 0, "cookies": []},
    "storage": lambda cmd: {"sim": True, "area": cmd.get("area", "local"), "count": 0, "items": {}},
    "emulate": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "applied": [], "reset": bool(cmd.get("reset"))},
    "snapshot": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "count": 1, "snapshot": '@e1 button "Sim"'},
    "detach": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "detached": True},
    "scroll": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "scrolled": True, "direction": cmd.get("direction", "down")},
    "select": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "value": str(cmd.get("value", ""))},
    "check": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "checked": bool(cmd.get("checked", True))},
    "back": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "url": "http://127.0.0.1/back"},
    "forward": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "url": "http://127.0.0.1/forward"},
    "frames": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "count": 1, "frames": [{"id": "MAIN", "url": "about:blank"}]},
    "console": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "count": 0, "messages": []},
    "drag": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "from": _point(cmd), "to": _point(cmd)},
    "windows": lambda cmd: [{"id": 1, "focused": True, "sim": True}],
    "waitUrl": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "url": "http://127.0.0.1/", "matched": True},
    "intercept": lambda cmd: {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "action": cmd.get("action", "list"),
        "enabled": cmd.get("action") != "disable",
        "count": 0,
        "requests": [],
        "authChallenges": [],
    },
    "perf": lambda cmd: {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "action": cmd.get("action", "metrics"),
        "metrics": {"Documents": 1, "Nodes": 10} if cmd.get("action", "metrics") == "metrics" else None,
        "profiling": cmd.get("action") == "start",
    },
    "guard": lambda cmd: {"sim": True, "tabId": cmd.get("tabId"), "challenge": False, "kind": None, "hints": []},
    "fingerprint": lambda cmd: {
        "sim": True,
        "tabId": cmd.get("tabId"),
        "webdriver": False,
        "automationLikely": False,
    },
    "debugger": lambda cmd: {"sim": True, "attached": [], "action": cmd.get("action", "list")},
    "pdf": lambda cmd: {
        "sim": True,
        "dataUrl": "data:application/pdf;base64,JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbXS9Db3VudCAwPj4KZW5kb2JqCnhyZWYKMCA3CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAxNSAwMDAwMCBuIAowMDAwMDAwMDY4IDAwMDAwIG4gCjAwMDAwMDAxMjIgMDAwMDAgbiAKdHJhaWxlcgo8PC9TaXplIDMvUm9vdCAxIDAgUj4+CnN0YXJ0eHJlZgo5NQolJUVPRgo=",
    },
}


def stub(cmd: dict) -> dict:
    op = cmd.get("op")
    handler = SIM.get(str(op))
    if handler is None:
        return {"ok": False, "error": f"sim does not implement op {op}"}
    return {"ok": True, "result": handler(cmd)}


def poll_once(wait: int = 20) -> bool:
    url = f"{BASE}/next?wait={wait}"
    req = urllib.request.Request(url, headers={"x-hic-token": TOKEN})
    try:
        with urllib.request.urlopen(req, timeout=wait + 10) as resp:
            if resp.status == 204:
                return True
            cmd = json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        print(f"poll failed {exc.code}", file=sys.stderr)
        time.sleep(2)
        return True
    except urllib.error.URLError as exc:
        print(f"bridge unreachable: {exc.reason}", file=sys.stderr)
        time.sleep(2)
        return True

    started = time.time()
    out = stub(cmd)
    out.update({"id": cmd["id"], "ms": int((time.time() - started) * 1000)})
    body = json.dumps(out).encode()
    post = urllib.request.Request(
        f"{BASE}/result",
        data=body,
        headers={"content-type": "application/json", "x-hic-token": TOKEN},
        method="POST",
    )
    with urllib.request.urlopen(post, timeout=10) as resp:
        resp.read()
    print(f"[sim] ran {cmd.get('op')} id={cmd['id']} ok={out.get('ok')}", file=sys.stderr)
    return True


def main() -> int:
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 3
    for _ in range(rounds):
        if not poll_once():
            break
    return 0


if __name__ == "__main__":
    sys.exit(main())
