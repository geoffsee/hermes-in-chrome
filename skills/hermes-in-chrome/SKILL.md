---
name: hermes-in-chrome
description: "Use when building or driving the hermes-in-chrome bridge."
version: 1.0.0
author: meta-g, Hermes Agent
license: MIT
platforms: [macos, linux]
metadata:
  hermes:
    tags: [browser, chrome, extension, cdp, bridge, launchd, mv3]
    related_skills: [macos-launchd-service-ops, native-bridge-integration]
---

# hermes-in-chrome

Local bridge (stdlib Python) plus a minimal MV3 extension that drives the user's **real**
Chrome - real profile, real logins - without relaunching the browser or copying the profile.
Repo: `~/workspace/hermes-in-chrome` (bridge/hic.py, extension/, scripts/). Not a vendor
extension clone; own code both sides.

## When to Use

- Developing, testing, or extending the hermes-in-chrome bridge or extension.
- Driving the user's real Chrome from an agent via `python3 bridge/hic.py '<op json>'`.
- Debugging bridge protocol issues: lost commands, wedged lanes, stalls after MV3 restarts.
- Chrome 136+ blocks `--remote-debugging-port` on the default profile, or TCC blocks profile
  snapshotting, and desktop control is too broad.
- Don't use for: headless/agent-browser automation (use the browser_* tools), OS-level desktop
  control (computer_use), or anything needing a captcha/fingerprint bypass (excluded by design).

## Architecture

    agent/CLI --POST /cmd--> bridge (127.0.0.1:8787) --GET /next (25s long-poll)--> extension
             <--result-------         <--POST /result-------------------------------  in tab

Protocol: every call carries `x-hic-token` (token file `~/.hermes/browser-bridge/token`).
Commands queue per **lane**: `tab:<id>` when `tabId` is set, else `default`. One command per
lane in flight (a tab's commands stay ordered); different lanes run concurrently (extension
runs 3 parallel pollers). `eval`/`cdp` use `chrome.debugger` -> `Runtime.evaluate` (CSP-safe).

Ops: `ping reload tabs active windows open close activate navigate back forward waitUrl
detach` | `eval cdp frames console perf debugger` | targeting `selector` / `by`+`value`+`nth`
/ `ref` (from `snapshot`) / `frame` | input `click dblclick hover press type fill select check
scroll drag upload` | read `text html find waitFor shot pdf` | session `network intercept
cookies storage emulate downloads dialog dialogs` | detection `guard fingerprint`.

## How to Run

All through `terminal(...)`:

    python3 bridge/hic.py serve                  # foreground bridge (or launchd service)
    python3 bridge/hic.py health                 # bridge + extension liveness
    python3 bridge/hic.py token                  # print the auth token
    python3 bridge/hic.py '{"op":"tabs"}'         # any op as JSON
    python3 bridge/hic.py eval 'document.title'  # shorthand forms
    python3 bridge/hic.py '{"op":"reload"}'       # hot-reload extension after edits

Service: `scripts/install-launchd.sh` / `uninstall-launchd.sh` (label
`com.hermes.hic-bridge`; logs in `~/.hermes/browser-bridge/`). Restart after editing
hic.py: `launchctl kickstart -k gui/$(id -u)/com.hermes.hic-bridge` (Hermes flags this and
needs user approval - batch all hic.py edits, restart once).

## Dev Loop (in order, each step gates the next)

1. Edit `bridge/hic.py` and/or `extension/background.js`.
2. Static: `node --check extension/background.js` and
   `python3 -m py_compile bridge/hic.py` - both exit 0.
3. `python3 scripts/test_bridge.py` - isolated in-process bridge + scripted pollers, no
   browser. Exit 0 with 17 checks (lanes, retries, rate limit, audit, cancel, stale lanes).
4. Restart the bridge (launchd) if hic.py changed; `python3 bridge/hic.py '{"op":"reload"}'
   if the extension changed`, then `python3 bridge/hic.py ping` shows the expected version.
5. Test page: `python3 -m http.server 8799 --bind 127.0.0.1` with cwd `/tmp/hic-boss`
   (fixtures: index.html, frame.html, guard.html, api/items - /tmp is ephemeral, recreate).
6. `python3 scripts/verify_boss.py` - real-browser suite. Exit 0.

When bumping `extension/manifest.json` version, update verify_boss.py's expected ping
version in the same edit - the suite asserts they match.

## Bridge semantics (the contract tests enforce)

- **Retries** (`HIC_RETRIES`, default 2): only idempotent read ops (ping/tabs/text/html/find/
  waitFor/snapshot/shot/pdf/network/console/frames/waitUrl/guard/fingerprint/perf/debugger,
  cookies|storage with action get) and only on transport-class errors. Side-effecting ops
  never auto-retry; per-command `retry:true` opts in, `retry:false` opts out.
- **Rate limit** (`HIC_RATE_PER_MIN`, default 0=off): token bucket; over-limit gets 429 +
  `Retry-After`.
- **Audit** (`audit.jsonl`): one record per command - params, result summaries (dataUrl/body/
  profile reduced to byte counts), error, ms, attempt, lane.
- **Cancel-on-timeout** only prevents execution before handout. A handed-out command keeps its
  lane busy until its result arrives or `HIC_STALE_HANDOUT` (default 120s) sweeps it.

## Pitfalls

- **Every dequeued command must be answered.** If the /next response write fails, re-queue the
  command and free its lane; on the extension side, post an error result even when the op
  crashes. Any gap here loses commands silently and wedges the lane until the stale sweep.
- **`chrome.storage.onChanged` fires for your own `storage.session` writes.** Restarting the
  poll loop from that handler churns workers on every persist and races in-flight commands -
  filter out your own persistence key first.
- **No `self` in a `@staticmethod`.** A recursive helper called as `self._f()` there raises
  NameError mid-dispatch while holding the queue lock; use plain index scanning instead.
- **`waitFor` element presence is not content waiting.** Assert `textContains`/`state` (e.g.
  `state:"enabled"`) or poll a condition; a pre-rendered empty div returns instantly.
- **DOM `.click()` and value assignment are untrusted.** Escalate to CDP `Input.*`; `fill`
  is click -> select-all -> Backspace -> `Input.insertText`. Select-all is Meta on macOS,
  Ctrl elsewhere (Ctrl+A on macOS moves to line start).
- **One frame only without `executionContextId`.** Iframes need per-frame contexts
  (`Page.createIsolatedWorld`); cross-origin frames work through the DOM/CDP route.
- **MV3 SW restarts lose in-memory maps** while debugger sessions persist. Persist attachment
  state to `chrome.storage.session` and reconcile by probing (`Runtime.evaluate 1`, tolerate
  "Another debugger is already attached").
- **`chrome.debugger` conflicts with open DevTools** on the same tab; the attach error is
  expected - switch tabs or close DevTools.
- **Restarting the bridge needs one launchd kickstart per hic.py edit batch** - it is flagged
  for user approval in-session, so static-check and test_bridge.py everything first.
- **`/tmp/hic-boss` fixtures are ephemeral** and verify_boss fails confusingly without them;
  serve over http://127.0.0.1, never file:// (extension file access is off).
- **Downloads: Chrome owns the absolute folder.** `downloads {dir:"sub"}` routes into a
  subfolder via `onDeterminingFilename`; absolute paths are refused; `allow:false` vetoes.
- **Blocked by design/Chrome, state it plainly:** vault-assisted login (vault targets the
  agent-browser session; secrets never relay in-band), per-tab proxy (profile-wide),
  OS-level keystrokes (agent's desktop-control tool instead), captcha/fingerprint evasion
  (detection only via `guard`/`fingerprint` + manual intervention).
- **Token is plaintext on disk** - same trust boundary as an unlocked browser session.

## Verification

- `python3 scripts/test_bridge.py` exits 0 (17 checks).
- `python3 scripts/verify_boss.py` exits 0 against real Chrome with the test server up.
- `python3 bridge/hic.py health` shows `extension_polled_within_60s: true` and empty
  `inflight`; `audit.jsonl` has per-command records with params and results.
