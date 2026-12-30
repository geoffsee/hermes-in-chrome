# Hermes in Chrome

A local bridge that lets a Hermes agent drive **your** Chrome — your profile, your logins —
without relaunching the browser, copying your profile, or granting Full Disk Access.

Not a clone of anyone else's extension: it's our own code, stdlib Python on one side and a
minimal MV3 service worker on the other.

## How it works

    agent / CLI              bridge (127.0.0.1:8787)              extension (MV3 SW)
    hic.py '<op>'  --POST--> queue  <--GET /next (long-poll 25s)--
                   <--wait--         --POST /result------------>  executes in your tab

The extension is the only client that can reach the browser, and it only ever dials out to
localhost. The bridge binds to `127.0.0.1` and requires a token from
`~/.hermes/browser-bridge/token`.

## Install

1. Start the bridge (leave it running):

       python3 bridge/hic.py serve

2. Print the token:

       python3 bridge/hic.py token

3. Load the extension: `chrome://extensions` → enable **Developer mode** → **Load unpacked**
   → pick the `extension/` directory of this repo.
4. The options page opens automatically on install. Paste the token, leave the base URL as
   `http://127.0.0.1:8787`, hit **Save**, then **Test connection**.

Badge on the toolbar icon is the honest status: `on` = polling, `off` = bridge unreachable,
`key` = token rejected.

## Use

    python3 bridge/hic.py health
    python3 bridge/hic.py tabs
    python3 bridge/hic.py eval 'document.title'
    python3 bridge/hic.py '{"op":"navigate","url":"https://example.com"}'
    python3 bridge/hic.py '{"op":"click","by":"text","value":"Submit"}'
    python3 bridge/hic.py '{"op":"snapshot","limit":80}'
    python3 bridge/hic.py shot          # -> PNG path on disk

### Ops

**Tabs / windows:** `ping`, `reload`, `tabs`, `active`, `windows`, `open`, `close`, `activate`,
`navigate`, `back`, `forward`, `waitUrl`, `detach`

**Page / CDP:** `eval`, `cdp`, `frames`, `console`, `perf` (`metrics|start|stop|status`),
`debugger` (`list|log|detachAll`)

**Targeting:** CSS `selector`, `ref` from `snapshot`, or locators `by` + `value`
(`text|role|label|placeholder`) with optional `nth` (1-based positional match), optional `frame`
iframe selector

**Input (trusted CDP where possible):** `click`, `dblclick`, `hover`, `press`, `type`, `fill`
(trusted keys + `Input.insertText`; DOM fallback), `select`, `check`, `scroll`, `drag`, `upload`

**Read / wait / capture:** `text`, `html`, `find`, `waitFor` (selector/ref/by, `textContains`,
`visible`, `state: attached|visible|hidden|enabled|disabled|checked|unchecked|editable`,
`networkIdle`), `shot` (`fullPage`, `selector`, `ref`), `pdf`

**Session / network:** `network` (`urlPattern`, `includeBody`, `includeRequest` for post data +
headers, `list`), `intercept` (Fetch domain: `enable|disable|list|continue|fulfill|fail|auth`,
optional `stubs` and `hold`), `cookies` (`get|set|clear`), `storage` (`local|session`,
`get|set|clear`), `emulate` (viewport + screen + orientation, UA + `clientHints`, headers, geo,
timezone, locale, `reset`), `downloads` (`allow`, `dir`)

**Safety checks (detection only):** `guard` (captcha / bot-wall detection; `wait:true` waits for
manual clearance), `fingerprint` (automation-signal report)

**Dialogs:** pass `dialog:"accept"|"dismiss"|"wait"` on ops that may hang; `dialog` answers a
pending box; `dialogs` lists open + recent (beforeunload included)

`eval` and `cdp` go through `chrome.debugger` (real CDP `Runtime.evaluate`), so page CSP
cannot block them. Chrome shows its "Hermes is debugging this browser" banner while a tab is
attached. `cdp` takes raw `{method, params}`.

Optional on most ops: `tabId` (default: active tab in the focused window), `timeout`, and
`activate:false` to skip raising a background tab before input.

## Bridge behaviour

- **Per-tab lanes:** commands carry a lane (`tab:<id>`, or `default` when no `tabId`). One
  command per lane is in flight at a time; different lanes run concurrently (the extension runs
  3 parallel pollers). A tab's commands stay strictly ordered.
- **Rate limiting:** `HIC_RATE_PER_MIN` (default `0` = off) caps command dispatches per minute
  with a token bucket; over-limit calls get `429` + `Retry-After`.
- **Retries:** `HIC_RETRIES` (default `2`) re-dispatches idempotent read ops (`text`, `shot`,
  `snapshot`, `network`, ...) on transport-class failures (worker restart, destroyed context,
  detached frame). Side-effecting ops (`click`, `navigate`, ...) never auto-retry; force with
  `retry:true` per command or disable with `retry:false`.
- **Audit:** `audit.jsonl` gets one record per command with parameters, result summaries (or
  error), duration, attempt count, and lane - not just a counter.
- **Stale lanes:** a handout whose answer never comes frees its lane after `HIC_STALE_HANDOUT`
  seconds (default 120).

## Files

    bridge/hic.py               bridge + CLI (stdlib only)
    extension/manifest.json     MV3 manifest
    extension/background.js     poll loop + op table
    extension/options.html      token/base config
    scripts/sim_client.py       fake extension for protocol tests
    scripts/test_bridge.py      isolated bridge tests (lanes, retries, rate, audit)
    scripts/verify_boss.py      real-browser regression suite (needs a test page on :8799)

## Service (launchd)

    scripts/install-launchd.sh
    scripts/uninstall-launchd.sh

    Label      com.hermes.hic-bridge
    Logs       ~/.hermes/browser-bridge/bridge.log, bridge.err.log, audit.jsonl

After editing `bridge/hic.py`, restart the LaunchAgent (`kill` the pid or `launchctl kickstart -k`).
After editing `extension/*`, send `{"op":"reload"}` or use **Reload** on `chrome://extensions`.

## Verified

Protocol (no browser): `scripts/test_bridge.py` - per-lane parallelism, same-lane ordering,
retry/no-retry policy, rate limiting, audit records, cancel-on-timeout, stale-lane recovery;
`scripts/sim_client.py` - ping, cancel-on-timeout, unknown-op errors.

Real Chrome (unpacked, live profile): trusted click + fill (asserted `isTrusted` input events),
iframe `eval`, `upload`, dialog auto-accept, `waitFor` text + state conditions, nth locators,
request-body capture, Fetch interception with stubbed responses, `perf` metrics + CPU profile,
`guard` detection, `fingerprint` report, `debugger` listing, downloads `dir`, mobile emulation
with client hints and orientation, full-page `shot`, `snapshot` + `ref` clicks, `network` body
capture, `cookies`/`storage`/`emulate`, history `back`, `scroll`, `pdf`, console buffer - see
`scripts/verify_boss.py`.

## Notes and limits

- **Security:** token-authenticated localhost only; `<all_urls>` means any tab you point at is
  readable. The token equals handing over your browser session.
- **Downloads:** the absolute folder is Chrome's setting; `downloads {dir: "sub"}` routes new
  files into a *subfolder* of it (Chrome rejects absolute paths from extensions), and
  `allow:false` vetoes downloads entirely via `chrome.downloads`.
- **File uploads:** `DOM.setFileInputFiles` hands real paths to Chrome - the file must be
  readable by the browser process (same machine/user). It cannot read files that exist only in
  another agent's sandbox.
- **HTTP auth:** `intercept {action:"enable", handleAuth:true}` surfaces `authRequired`
  challenges (listed in `intercept list`); they are answered "Default" so Chrome shows its own
  credential prompt. Credentials deliberately never pass through the bridge - fill them
  manually in the browser.
- **Vault-assisted login:** not possible - `browser_vault` fills forms in the separate
  agent-browser session, not in extension-driven tabs, and secrets are never relayed in-band.
- **Proxy:** not supported. Chrome's proxy is profile-wide, so a per-tab proxy cannot be set
  without changing the whole browser's traffic.
- **Captcha / bot walls:** `guard` detects common challenges and `wait:true` pauses for you to
  solve them by hand. Automated defeat is excluded by design. `fingerprint` reports automation
  signals sites can see; evasion is excluded by design.
- **OS-level keystrokes:** out of scope for the extension (no native component). When
  browser-level `press`/`type` is not enough (OS dialogs, non-DOM surfaces), the agent uses its
  desktop-control tool instead.
- **MV3:** `chrome.alarms` keepalive + 25s long-poll keeps the workers alive; debugger
  attachment state is persisted and reconciled across service-worker restarts
  (`chrome.storage.session`).
- **DevTools:** another debugger on the same tab blocks attach - close DevTools or use another
  tab. `debugger {action:"list"}` shows live attachments; idle tabs detach after 60s.