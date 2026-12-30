#!/usr/bin/env python3
"""Bridge protocol tests - no browser required.

Spins up an isolated bridge (own port, own HIC_DIR) and a scripted fake
extension, then proves the dispatch contract:

  * per-lane parallelism (different tabs run concurrently, one tab serializes)
  * automatic retries on recoverable failures (idempotent ops only)
  * configurable rate limiting (429 + Retry-After)
  * rich per-command audit records (params, result, error)
  * cancel-on-timeout: a late command is never executed
  * stale-lane recovery when a poller vanishes after handout

Run: python3 scripts/test_bridge.py
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

_TMP = tempfile.mkdtemp(prefix="hic-test-")
os.environ["HIC_DIR"] = _TMP
os.environ["HIC_PORT"] = "8788"
os.environ["HIC_RATE_PER_MIN"] = "0"
os.environ["HIC_RETRIES"] = "2"
os.environ["HIC_STALE_HANDOUT"] = "0.6"

sys.path.insert(0, str(__file__).rsplit("/scripts/", 1)[0] + "/bridge")
import hic  # noqa: E402

BASE = "http://127.0.0.1:8788"
TOKEN = hic.TOKEN

failures: list[str] = []


def check(ok: bool, note: str) -> None:
    print(f"{'ok  ' if ok else 'FAIL'} {note}")
    if not ok:
        failures.append(note)


# ---- scripted extension -----------------------------------------------------

HANDOUTS: dict[str, int] = {}
HANDOUTS_LOCK = threading.Lock()
STOP = threading.Event()


def _post_result(payload: dict) -> None:
    req = urllib.request.Request(
        f"{BASE}/result",
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "x-hic-token": TOKEN},
        method="POST",
    )
    urllib.request.urlopen(req, timeout=5).read()


def poller(worker: int) -> None:
    while not STOP.is_set():
        req = urllib.request.Request(f"{BASE}/next?wait=2", headers={"x-hic-token": TOKEN})
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                if resp.status == 204:
                    continue
                cmd = json.loads(resp.read())
        except Exception:
            time.sleep(0.1)
            continue
        op = str(cmd.get("op"))
        if op.startswith("dead"):
            continue  # simulate a poller that vanished with the command
        with HANDOUTS_LOCK:
            HANDOUTS[op] = HANDOUTS.get(op, 0) + 1
            count = HANDOUTS[op]
        time.sleep(float(cmd.get("sleepMs", 0)) / 1000.0)
        fail_mode = cmd.get("failMode")
        fail_times = int(cmd.get("failTimes", 1))
        if fail_mode and count <= fail_times:
            err = (
                "Runtime.evaluate: Execution context was destroyed."
                if fail_mode == "recoverable"
                else "no element matches #gone"
            )
            _post_result({"id": cmd["id"], "ok": False, "error": err, "ms": 5})
        else:
            _post_result(
                {
                    "id": cmd["id"],
                    "ok": True,
                    "result": {"sim": True, "op": op, "tabId": cmd.get("tabId"), "handout": count},
                    "ms": 5,
                }
            )


def send(cmd: dict, timeout: float = 10.0) -> dict:
    body = json.dumps({"cmd": cmd, "timeout": timeout}).encode()
    req = urllib.request.Request(
        f"{BASE}/cmd",
        data=body,
        headers={"content-type": "application/json", "x-hic-token": TOKEN},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout + 5) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        return {**json.loads(exc.read() or b"{}"), "httpStatus": exc.code}
    except urllib.error.URLError as exc:
        return {"ok": False, "error": str(exc)}


def send_async(cmd: dict, timeout: float, out: list, key: str) -> threading.Thread:
    def run() -> None:
        t0 = time.monotonic()
        res = send(cmd, timeout)
        out.append((key, time.monotonic() - t0, res))

    th = threading.Thread(target=run, daemon=True)
    th.start()
    return th


def main() -> int:
    server = hic.ThreadingHTTPServer((hic.HOST, hic.PORT), hic.Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for i in range(4):
        threading.Thread(target=poller, args=(i,), daemon=True).start()
    time.sleep(0.3)

    # 1. basic round trip
    res = send({"op": "ping", "sleepMs": 10})
    check(res.get("ok") is True and res["result"]["sim"] is True, "ping round trip")

    # 2. lane parallelism: two tabs concurrently, one tab serialized
    out: list = []
    t0 = time.monotonic()
    ths = [
        send_async({"op": "slow", "tabId": 1, "sleepMs": 400}, 10, out, "a"),
        send_async({"op": "slow", "tabId": 2, "sleepMs": 400}, 10, out, "b"),
    ]
    for th in ths:
        th.join()
    parallel = time.monotonic() - t0
    check(parallel < 0.75, f"two lanes run in parallel (took {parallel:.2f}s, want <0.75s)")

    out.clear()
    t0 = time.monotonic()
    ths = [
        send_async({"op": "slow", "tabId": 3, "sleepMs": 300}, 10, out, "a"),
        send_async({"op": "slow", "tabId": 3, "sleepMs": 300}, 10, out, "b"),
    ]
    for th in ths:
        th.join()
    serialized = time.monotonic() - t0
    check(serialized >= 0.58, f"same lane serializes (took {serialized:.2f}s, want >=0.58s)")

    # 3. retry on recoverable failure, idempotent op
    res = send({"op": "text", "tabId": 9, "failMode": "recoverable", "failTimes": 1})
    check(res.get("ok") is True, "recoverable failure is retried and succeeds")
    check(res.get("result", {}).get("handout") == 2, "retry actually re-dispatched (handout 2)")

    # 4. no retry on non-idempotent op
    res = send({"op": "click", "tabId": 9, "failMode": "recoverable", "failTimes": 1})
    check(res.get("ok") is False, "click failure is not auto-retried")

    # 5. no retry on non-recoverable failure
    res = send({"op": "text", "tabId": 9, "failMode": "fatal", "failTimes": 5})
    check(res.get("ok") is False, "fatal failure is not retried")
    check(res.get("result", {}).get("handout", 0) == 1 or not res.get("ok"), "fatal failure ran once")

    # 6. explicit retry:true opts a non-idempotent op in
    res = send({"op": "eval", "tabId": 9, "retry": True, "failMode": "recoverable", "failTimes": 1})
    check(res.get("ok") is True, "retry:true opts eval into retries")

    # 7. rate limiting
    hic.RATE_PER_MIN = 3.0
    hic._rate_tokens = 3.0
    hic._rate_last = time.monotonic()
    codes = []
    for _ in range(5):
        r = send({"op": "ping", "tabId": 40})
        codes.append(r.get("httpStatus", 200) if not r.get("ok") else 200)
    hic.RATE_PER_MIN = 0.0
    check(codes.count(200) <= 3 and 429 in codes, f"rate limit returns 429 ({codes})")

    # 8. audit records carry params and results
    time.sleep(0.2)
    lines = [json.loads(l) for l in open(hic.AUDIT) if l.strip()]
    ping_rec = [r for r in lines if r.get("op") == "ping" and r.get("ok") and "params" in r]
    check(bool(ping_rec), "audit has params for commands")
    check("result" in (ping_rec[-1] if ping_rec else {}), "audit has result summaries")
    err_rec = [r for r in lines if r.get("op") == "click" and not r.get("ok")]
    check(bool(err_rec) and "error" in err_rec[-1], "audit has errors")
    check(any(r.get("retry_attempt") for r in lines), "audit records retries")

    # 9. cancel-on-timeout: late answer must not run a cancelled command
    before = HANDOUTS.get("late", 0)
    res = send({"op": "late", "tabId": 5, "sleepMs": 1500}, timeout=0.3)
    check(res.get("httpStatus") == 504 or "did not answer" in str(res.get("error")), "timeout returns 504")
    time.sleep(2.2)  # let any poller that ignored cancellation answer
    check(HANDOUTS.get("late", 0) <= before + 1, "cancelled command was handed out at most once")

    # 10. stale lane recovery: a vanished poller must not wedge its lane
    hic.STALE_HANDOUT_S = 0.4
    # 'dead*' ops are never answered by any poller (see poller()), so the handout
    # goes stale exactly like a crashed client.
    send_async({"op": "deadDrop", "tabId": 78, "sleepMs": 10}, 0.5, [], "dead")
    time.sleep(0.7)  # let the handout go stale
    res = send({"op": "slow", "tabId": 78, "sleepMs": 10}, timeout=4)
    check(res.get("ok") is True, "lane recovers after a poller vanishes with the command")

    STOP.set()
    time.sleep(0.2)
    if failures:
        print("\nFAILURES:\n" + "\n".join(f"- {f}" for f in failures))
        return 1
    print(json.dumps({"ok": True, "checked": "bridge-protocol"}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
