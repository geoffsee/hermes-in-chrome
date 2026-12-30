#!/usr/bin/env python3
"""End-to-end verification against the real extension + bridge."""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request

sys.path.insert(0, str(__file__).rsplit("/scripts/", 1)[0] + "/bridge")
import hic  # noqa: E402

PAGE = "http://127.0.0.1:8799/index.html"
UP = "/tmp/hic-boss/proposal.txt"


def must(ok: dict, note: str) -> dict:
    if not ok.get("ok"):
        raise SystemExit(f"{note}: {json.dumps(ok)[:500]}")
    return ok.get("result") or {}


def main() -> int:
    try:
        with urllib.request.urlopen(PAGE, timeout=2) as resp:
            if resp.status != 200:
                raise OSError(f"HTTP {resp.status}")
    except (urllib.error.URLError, OSError) as exc:
        raise SystemExit(
            "test page not reachable at {page}\n"
            "start: python3 -m http.server 8799 --bind 127.0.0.1 --directory /tmp/hic-boss\n"
            f"({exc})".format(page=PAGE)
        ) from exc

    failures: list[str] = []
    tab = None
    try:
        opened = hic.call({"op": "open", "url": PAGE, "active": True})
        tab = (opened.get("result") or {}).get("tabId")
        if not tab:
            raise SystemExit(f"open failed: {opened}")
        must(
            hic.call(
                {"op": "navigate", "tabId": tab, "url": PAGE, "timeout": 15000},
            ),
            "navigate test page",
        )
        must(
            hic.call(
                {"op": "waitFor", "tabId": tab, "selector": "#h", "timeout": 10000},
            ),
            "page ready",
        )

        ping = must(hic.call({"op": "ping"}), "ping")
        if ping.get("version") != "0.3.0":
            failures.append(f"version expected 0.3.0 got {ping.get('version')}")

        must(hic.call({"op": "eval", "tabId": tab, "code": "document.title"}), "eval title")
        snap = must(hic.call({"op": "snapshot", "tabId": tab, "limit": 12}), "snapshot")
        if snap.get("count", 0) < 2:
            failures.append(f"snapshot sparse: {snap.get('count')}")

        must(hic.call({"op": "fill", "tabId": tab, "selector": "#name", "text": "Ada"}), "fill")
        log0 = must(hic.call({"op": "text", "tabId": tab, "selector": "#log"}), "log after fill")
        if "input:true" not in str(log0.get("text", "")):
            failures.append(f"fill did not fire a trusted input event: {log0.get('text')}")
        must(
            hic.call(
                {"op": "click", "tabId": tab, "selector": "#clickBtn", "dialog": "accept"},
            ),
            "click",
        )
        log = must(hic.call({"op": "text", "tabId": tab, "selector": "#log"}), "log after click")
        if "click:true:Ada" not in str(log.get("text", "")):
            failures.append(f"trusted click log missing: {log.get('text')}")

        must(hic.call({"op": "select", "tabId": tab, "selector": "#role", "value": "staff"}), "select")
        must(hic.call({"op": "check", "tabId": tab, "selector": "#agree", "checked": True}), "check")
        must(hic.call({"op": "upload", "tabId": tab, "selector": "#file", "files": [UP]}), "upload")

        must(
            hic.call(
                {
                    "op": "waitFor",
                    "tabId": tab,
                    "selector": "#lateText",
                    "textContains": "ready-marker-42",
                    "timeout": 5000,
                },
            ),
            "waitFor text",
        )

        net = hic.call(
            {"op": "network", "tabId": tab, "urlPattern": "/api/items", "timeout": 1000},
        )
        # Prime network capture with a user click-driven fetch.
        hic.call({"op": "click", "tabId": tab, "selector": "#fetchBtn"})
        net = must(
            hic.call(
                {
                    "op": "network",
                    "tabId": tab,
                    "urlPattern": "/api/items",
                    "includeBody": True,
                    "timeout": 8000,
                },
            ),
            "network",
        )
        if net.get("status") != 200:
            failures.append(f"network status {net.get('status')}")

        before_y = must(hic.call({"op": "eval", "tabId": tab, "code": "window.scrollY"}), "scrollY before")
        must(hic.call({"op": "scroll", "tabId": tab, "selector": "#tall", "direction": "down", "amount": 8}), "scroll")
        time.sleep(0.3)
        after_y = must(hic.call({"op": "eval", "tabId": tab, "code": "window.scrollY"}), "scrollY after")
        if float(after_y.get("value") or 0) <= float(before_y.get("value") or 0):
            failures.append(f"scrollY did not increase: {before_y} -> {after_y}")

        shot = must(hic.call({"op": "shot", "tabId": tab, "fullPage": True}), "fullPage shot")
        if not (shot.get("path") or shot.get("dataUrl")):
            failures.append("shot missing payload")

        pdf = must(hic.call({"op": "pdf", "tabId": tab}), "pdf")
        if not pdf.get("path") and not pdf.get("dataUrl"):
            failures.append("pdf missing payload")

        frames = must(hic.call({"op": "frames", "tabId": tab}), "frames")
        if frames.get("count", 0) < 2:
            failures.append("expected iframe in frames list")

        must(
            hic.call({"op": "eval", "tabId": tab, "code": "console.log('hic-verify-console')"}),
            "console emit",
        )
        time.sleep(0.3)
        cons = must(hic.call({"op": "console", "tabId": tab, "limit": 20}), "console read")
        if not any("hic-verify-console" in str(m.get("text", "")) for m in cons.get("messages", [])):
            failures.append("console buffer did not capture message")

        must(hic.call({"op": "cookies", "action": "get", "url": "http://127.0.0.1:8799/"}), "cookies")
        must(hic.call({"op": "storage", "tabId": tab, "area": "local", "action": "get"}), "storage")
        must(hic.call({"op": "emulate", "tabId": tab, "reset": True}), "emulate reset")
        must(hic.call({"op": "downloads", "tabId": tab, "limit": 3}), "downloads")
        must(hic.call({"op": "windows", "tabs": False}), "windows")

        # Positional locator: second of two identically-labelled buttons.
        must(hic.call({"op": "click", "tabId": tab, "by": "text", "value": "Pick me", "nth": 2}), "nth click")
        log1 = must(hic.call({"op": "text", "tabId": tab, "selector": "#log"}), "log after nth")
        if "twin:1" not in str(log1.get("text", "")):
            failures.append(f"nth:2 clicked the wrong twin: {log1.get('text')}")

        # waitFor state conditions.
        for state, sel in (("enabled", "#enableLater"), ("hidden", "#secret"), ("unchecked", "#tick")):
            st = hic.call({"op": "waitFor", "tabId": tab, "selector": sel, "state": state, "timeout": 5000})
            if not st.get("ok"):
                failures.append(f"waitFor state={state} on {sel} failed: {st.get('error')}")

        # Request-body capture.
        must(hic.call({"op": "click", "tabId": tab, "selector": "#postBtn"}), "post click")
        time.sleep(0.5)
        net_list = must(
            hic.call({"op": "network", "tabId": tab, "list": True, "includeRequest": True, "limit": 30}),
            "network list",
        )
        post = [r for r in net_list.get("requests", []) if r.get("method") == "POST" and r.get("hasPostData")]
        if not post or "hello" not in str(post[-1].get("postData", "")):
            failures.append(f"post body not captured: {post[-1] if post else 'no POST request'}")

        # Fetch interception with a stubbed response.
        must(
            hic.call(
                {
                    "op": "intercept",
                    "tabId": tab,
                    "action": "enable",
                    "patterns": [{"urlPattern": "/api/items"}],
                    "stubs": [
                        {
                            "urlPattern": "/api/items",
                            "responseCode": 200,
                            "body": '{"ok":"stub"}',
                            "headers": {"content-type": "application/json"},
                        }
                    ],
                }
            ),
            "intercept enable",
        )
        must(hic.call({"op": "click", "tabId": tab, "selector": "#fetchBtn"}), "fetch click")
        time.sleep(0.8)
        log2 = must(hic.call({"op": "text", "tabId": tab, "selector": "#log"}), "log after stub")
        if "fetch:stub" not in str(log2.get("text", "")):
            failures.append(f"stub response did not reach the page: {log2.get('text')}")
        inter = must(hic.call({"op": "intercept", "tabId": tab, "action": "list"}), "intercept list")
        if inter.get("count", 0) < 1:
            failures.append("intercept did not record the paused request")
        must(hic.call({"op": "intercept", "tabId": tab, "action": "disable"}), "intercept disable")

        # Performance metrics + CPU profile.
        perf = must(hic.call({"op": "perf", "tabId": tab, "action": "metrics"}), "perf metrics")
        if not perf.get("metrics"):
            failures.append("perf metrics empty")
        must(hic.call({"op": "perf", "tabId": tab, "action": "start"}), "perf start")
        must(
            hic.call({"op": "eval", "tabId": tab, "code": "(() => { let x = 0; for (let i = 0; i < 2e6; i++) x += i; return x; })()"}),
            "cpu burn",
        )
        prof = must(hic.call({"op": "perf", "tabId": tab, "action": "stop"}), "perf stop")
        if not prof.get("samples"):
            failures.append("cpu profile has no samples")

        # Challenge detection (detection only - no bypass).
        must(hic.call({"op": "navigate", "tabId": tab, "url": "http://127.0.0.1:8799/guard.html"}), "nav guard")
        guard = must(hic.call({"op": "guard", "tabId": tab}), "guard")
        if not guard.get("challenge"):
            failures.append(f"guard missed the simulated challenge: {guard}")

        # Automation fingerprint report (detection only).
        fp = must(hic.call({"op": "fingerprint", "tabId": tab}), "fingerprint")
        if "webdriver" not in fp:
            failures.append("fingerprint missing webdriver flag")

        # Debugger attachment listing.
        dbg = must(hic.call({"op": "debugger", "action": "list"}), "debugger list")
        if tab not in [a.get("tabId") for a in dbg.get("attached", [])]:
            failures.append("debugger list does not show our attached tab")

        # Download routing into a subfolder of Chrome's download dir.
        dl = must(hic.call({"op": "downloads", "tabId": tab, "dir": "hic-test"}), "downloads dir")
        if not dl.get("dir_enforced"):
            failures.append(f"downloads dir not configured: {dl}")

        # Mobile emulation: viewport + screen + orientation + client hints.
        must(
            hic.call(
                {
                    "op": "emulate",
                    "tabId": tab,
                    "viewport": {
                        "width": 390,
                        "height": 844,
                        "deviceScaleFactor": 3,
                        "mobile": True,
                        "screenWidth": 390,
                        "screenHeight": 844,
                        "orientation": {"type": "portraitPrimary", "angle": 0},
                    },
                    "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
                    "clientHints": {"platform": "iOS", "platformVersion": "17.0", "mobile": True},
                }
            ),
            "emulate mobile",
        )
        w = must(hic.call({"op": "eval", "tabId": tab, "code": "window.innerWidth"}), "innerWidth")
        if int(w.get("value") or 0) != 390:
            failures.append(f"viewport emulation failed: innerWidth={w.get('value')}")
        must(hic.call({"op": "emulate", "tabId": tab, "reset": True}), "emulate reset again")
        must(hic.call({"op": "navigate", "tabId": tab, "url": PAGE}), "nav back to test page")

        # History: bounce away and come back.
        must(hic.call({"op": "navigate", "tabId": tab, "url": "https://example.com/"}), "nav away")
        must(hic.call({"op": "back", "tabId": tab}), "back")
        must(hic.call({"op": "waitUrl", "tabId": tab, "urlPattern": "8799", "timeout": 8000}), "waitUrl")

        must(hic.call({"op": "detach", "tabId": tab}), "detach")
    finally:
        if tab:
            hic.call({"op": "close", "tabId": tab})

    if failures:
        print("FAILURES:\n" + "\n".join(f"- {f}" for f in failures))
        return 1
    print(json.dumps({"ok": True, "checked": "boss-suite"}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())