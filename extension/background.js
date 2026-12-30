// Hermes in Chrome - service worker.
// Long-polls a local bridge, executes ops per command, posts results back.
// Several workers poll in parallel: the bridge dispatches per tab lane, so
// commands for different tabs run concurrently while a tab's own commands
// stay serialized.
//
// Page work goes through chrome.debugger (CDP) wherever it matters: input is then
// trusted browser input (not a synthetic DOM event), JavaScript dialogs can be
// answered, iframes are addressable by frame, file inputs can be set from disk and
// downloads can be captured. DOM-based code stays as a fallback only.

const DEFAULT_BASE = "http://127.0.0.1:8787";
const WORKER_COUNT = 3; // parallel pollers; the bridge serializes per tab lane

const attached = new Set(); // tabs with a debugger session
const domainsReady = new Set(); // tabs where Page.enable + Runtime.enable succeeded
const domainAttempted = new Set(); // do not retry domain enabling on every call
const frameContexts = new Map(); // tabId -> Map(frameId -> executionContextId)
const loadWaiters = new Map(); // tabId -> Set(fn) resolved on Page.loadEventFired
const dialogLog = []; // recent JavaScript dialogs, newest last
const pendingDialogs = new Map(); // tabId -> dialog record still open
const consoleLog = new Map(); // tabId -> recent Runtime.consoleAPICalled records

let loopGeneration = 0;
const workers = new Set(); // ids of running pump workers
const activeCmds = new Map(); // tabId -> command currently executing (dialog policy)

const refs = new Map(); // tabId -> Map("@e3" -> backendNodeId)
const networkState = new Map(); // tabId -> {enabled, requests, order, inflight}
const emulationState = new Map(); // tabId -> Set(applied overrides)
const fetchState = new Map(); // tabId -> {enabled, patterns, hold, stubs, paused, auth}
const perfState = new Map(); // tabId -> {profiling, started}
const lastUsed = new Map(); // tabId -> ms timestamp of the last CDP call
const IDLE_DETACH_MS = 60000;

// ---- service-worker state persistence ---------------------------------------
// chrome.debugger sessions survive an MV3 worker restart; the in-memory maps do
// not. Persist the attachment picture and reconcile it on boot.

const PERSIST_KEY = "hicState";
let persistTimer = null;

function persistState() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    persistTimer = null;
    try {
      await chrome.storage.session.set({
        [PERSIST_KEY]: {
          attached: Array.from(attached),
          domainsReady: Array.from(domainsReady),
          network: Object.fromEntries(
            Array.from(networkState.entries()).map(([tabId, st]) => [tabId, { enabled: st.enabled }]),
          ),
          emulation: Object.fromEntries(
            Array.from(emulationState.entries()).map(([tabId, set]) => [tabId, Array.from(set)]),
          ),
          fetch: Object.fromEntries(
            Array.from(fetchState.entries()).map(([tabId, st]) => [
              tabId,
              { enabled: st.enabled, patterns: st.patterns, hold: st.hold, handleAuth: st.handleAuth },
            ]),
          ),
          downloads: { allow: DOWNLOADS.allow, dir: DOWNLOADS.dir },
          ts: Date.now(),
        },
      });
    } catch {
      /* storage.session unavailable - persistence is best-effort */
    }
  }, 250);
}

async function restoreState() {
  let saved = {};
  try {
    ({ [PERSIST_KEY]: saved } = await chrome.storage.session.get(PERSIST_KEY));
  } catch {
    return { restored: 0 };
  }
  if (!saved || !Array.isArray(saved.attached)) return { restored: 0 };
  if (saved.downloads) {
    if (saved.downloads.allow !== undefined) DOWNLOADS.allow = !!saved.downloads.allow;
    if (saved.downloads.dir) DOWNLOADS.dir = String(saved.downloads.dir);
  }
  let restored = 0;
  for (const tabId of saved.attached) {
    try {
      await chrome.tabs.get(tabId); // tab gone -> nothing to reconcile
    } catch {
      continue;
    }
    // Probe the surviving debugger session instead of trusting the snapshot.
    let live = false;
    try {
      await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", { expression: "1" });
      live = true;
    } catch {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
        live = true;
      } catch {
        /* another debugger owns it or attach is refused; skip */
      }
    }
    if (!live) continue;
    attached.add(tabId);
    lastUsed.set(tabId, Date.now());
    if ((saved.domainsReady || []).includes(tabId)) domainsReady.add(tabId);
    const net = (saved.network || {})[tabId];
    if (net && net.enabled) netState(tabId).enabled = true;
    for (const label of (saved.emulation || {})[tabId] || []) emulationApplied(tabId).add(label);
    restored += 1;
  }
  return { restored };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- input descriptors ------------------------------------------------------

// CDP Input.* modifier bitmask: Alt=1, Ctrl=2, Meta/Command=4, Shift=8.
const MODIFIER_BITS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

// Ctrl/Meta suppress the character so Ctrl+A selects instead of typing "a".
const MODIFIERS_TEXT_BLOCK = 2 | 4;

function modifierMask(list) {
  if (!Array.isArray(list)) return 0;
  return list.reduce((acc, name) => acc | (MODIFIER_BITS[String(name).toLowerCase()] || 0), 0);
}

// Named keys -> {key, code, windowsVirtualKeyCode, text}. text is what the page
// would receive as a character; keys without text are pure key events.
const NAMED_KEYS = {
  enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", vk: 9 },
  escape: { key: "Escape", code: "Escape", vk: 27 },
  esc: { key: "Escape", code: "Escape", vk: 27 },
  backspace: { key: "Backspace", code: "Backspace", vk: 8 },
  delete: { key: "Delete", code: "Delete", vk: 46 },
  space: { key: " ", code: "Space", vk: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
  home: { key: "Home", code: "Home", vk: 36 },
  end: { key: "End", code: "End", vk: 35 },
  pageup: { key: "PageUp", code: "PageUp", vk: 33 },
  pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
};

function keyDescriptor(raw) {
  const name = String(raw == null ? "" : raw);
  const named = NAMED_KEYS[name.toLowerCase()];
  if (named) return { ...named };
  if (name.length !== 1) throw new Error(`unsupported key: ${name}`);
  const vk = name.toUpperCase().charCodeAt(0);
  const code = /[a-z]/i.test(name) ? `Key${name.toUpperCase()}` : /[0-9]/.test(name) ? `Digit${name}` : "";
  return { key: name, code, vk, text: name };
}

// ---- in-page helpers --------------------------------------------------------
// Injected into Runtime.evaluate as source text; no backticks/quotes surprises.

const IN_PAGE = String.raw`
function hicNorm(s) { return String(s == null ? "" : s).replace(/\s+/g, " ").trim(); }
function hicStyleVisible(el) {
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return false;
  const cs = getComputedStyle(el);
  if (!cs) return false;
  if (cs.visibility === "hidden" || cs.visibility === "collapse") return false;
  if (cs.display === "none") return false;
  if (Number(cs.opacity) === 0) return false;
  return true;
}
function hicRole(el) {
  const explicit = el.getAttribute ? el.getAttribute("role") : null;
  if (explicit) return hicNorm(explicit).split(" ")[0].toLowerCase();
  const t = el.tagName.toLowerCase();
  if (t === "a") return el.hasAttribute("href") ? "link" : "";
  if (t === "button") return "button";
  if (t === "select") return "combobox";
  if (t === "textarea") return "textbox";
  if (t === "input") {
    const ty = String(el.type || "text").toLowerCase();
    if (["button", "submit", "reset", "image", "file"].indexOf(ty) >= 0) return "button";
    if (ty === "checkbox") return "checkbox";
    if (ty === "radio") return "radio";
    if (ty === "range") return "slider";
    if (ty === "number") return "spinbutton";
    return "textbox";
  }
  if (/^h[1-6]$/.test(t)) return "heading";
  if (t === "img") return "img";
  if (t === "li") return "listitem";
  if (t === "option") return "option";
  if (t === "nav") return "navigation";
  if (t === "main") return "main";
  if (t === "form") return "form";
  if (t === "table") return "table";
  if (t === "dialog") return "dialog";
  return "";
}
function hicName(el) {
  const aria = el.getAttribute ? el.getAttribute("aria-label") : null;
  if (aria) return hicNorm(aria);
  const labelled = el.getAttribute ? el.getAttribute("aria-labelledby") : null;
  if (labelled) {
    const parts = labelled.split(/\s+/).map(function (id) { const n = document.getElementById(id); return n ? n.textContent : ""; });
    if (hicNorm(parts.join(" "))) return hicNorm(parts.join(" "));
  }
  if (el.labels && el.labels.length) {
    return hicNorm(Array.prototype.map.call(el.labels, function (l) { return l.textContent; }).join(" "));
  }
  const t = el.tagName.toLowerCase();
  if (t === "input" || t === "textarea" || t === "select") {
    if (el.value && (el.type === "submit" || el.type === "button")) return hicNorm(el.value);
    if (el.placeholder) return hicNorm(el.placeholder);
    return "";
  }
  return hicNorm(el.innerText || el.textContent || "");
}
function hicCssPath(el) {
  if (!el || el.nodeType !== 1) return null;
  const uniq = function (sel) {
    try { const hits = document.querySelectorAll(sel); return hits.length === 1 && hits[0] === el; } catch (e) { return false; }
  };
  if (el.id) { const sel = "#" + CSS.escape(el.id); if (uniq(sel)) return sel; }
  const parts = [];
  let cur = el;
  while (cur && cur.nodeType === 1 && parts.length < 8) {
    let part = cur.tagName.toLowerCase();
    if (cur.id) { const sel = "#" + CSS.escape(cur.id); if (uniq(sel)) { parts.unshift(sel); cur = null; break; } }
    const parent = cur.parentElement;
    if (parent) {
      const same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === cur.tagName; });
      if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
    }
    parts.unshift(part);
    cur = parent;
  }
  const path = parts.join(" > ");
  if (uniq(path)) return path;
  const mark = "hic-" + Math.random().toString(36).slice(2);
  el.setAttribute("data-hic-loc", mark);
  return '[data-hic-loc="' + mark + '"]';
}
function hicLocateAll(by, value, tag, limit) {
  const want = hicNorm(value).toLowerCase();
  const scope = document.querySelectorAll(tag || "*");
  const out = [];
  for (let i = 0; i < scope.length && out.length < limit; i += 1) {
    const el = scope[i];
    const t = el.tagName.toLowerCase();
    if (t === "script" || t === "style" || t === "meta" || t === "link" || t === "head" || t === "html") continue;
    if (!want) continue;
    if (by === "text") {
      const hay = hicNorm(el.innerText || (el.value != null ? el.value : "") || "").toLowerCase();
      if (!hay || hay.indexOf(want) < 0) continue;
      let deeper = false;
      for (let j = 0; j < el.children.length; j += 1) {
        const chay = hicNorm(el.children[j].innerText || "").toLowerCase();
        if (chay && chay.indexOf(want) >= 0) { deeper = true; break; }
      }
      if (!deeper) out.push(el);
    } else if (by === "role") {
      const role = hicRole(el).toLowerCase();
      if (role === want || role.indexOf(want) === 0) out.push(el);
    } else if (by === "label") {
      const hay = (hicName(el) + " " + (el.getAttribute("placeholder") || "") + " " + (el.getAttribute("aria-label") || "")).toLowerCase();
      if (hay.indexOf(want) >= 0 && (t === "input" || t === "textarea" || t === "select" || el.isContentEditable)) out.push(el);
    } else if (by === "placeholder") {
      const ph = String((el.getAttribute && (el.getAttribute("placeholder") || el.getAttribute("aria-placeholder"))) || "").toLowerCase();
      if (ph && ph.indexOf(want) >= 0) out.push(el);
    }
  }
  return out;
}
function hicLocate(by, value, tag, nth) {
  const hits = hicLocateAll(by, value, tag, nth && nth > 0 ? nth : 1);
  if (!hits.length) return null;
  const idx = nth && Number(nth) > 0 ? Math.min(Number(nth), hits.length) - 1 : 0;
  return hits[idx];
}
function hicStateOk(el, state) {
  if (state === "attached") return true;
  if (!el) return state === "hidden";
  if (state === "visible") return hicStyleVisible(el);
  if (state === "hidden") return !hicStyleVisible(el);
  if (state === "enabled") return !el.disabled;
  if (state === "disabled") return !!el.disabled;
  if (state === "checked") return !!el.checked;
  if (state === "unchecked") return !el.checked;
  if (state === "editable") {
    return el.isContentEditable || (!el.disabled && !el.readOnly && ("value" in el));
  }
  throw new Error("unknown waitFor state: " + state);
}
`;

function inPage(body) {
  // Always async: several injected bodies await inside their polling loops, and
  // Runtime.evaluate is called with awaitPromise so the promise is unwrapped.
  return `(async () => { ${IN_PAGE}\n${body} })()`;
}

// ---- CDP plumbing -----------------------------------------------------------

async function debuggee(tabId) {
  lastUsed.set(tabId, Date.now());
  const target = { tabId };
  if (!attached.has(tabId)) {
    try {
      await chrome.debugger.attach(target, "1.3");
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      if (!msg.includes("Another debugger is already attached")) throw err;
    }
    attached.add(tabId);
  }
  if (!domainsReady.has(tabId) && !domainAttempted.has(tabId)) {
    domainAttempted.add(tabId);
    let pageOk = false;
    // Page: javascriptDialogOpening + loadEventFired. Runtime: per-frame contexts.
    try {
      await chrome.debugger.sendCommand(target, "Page.enable", {});
      pageOk = true;
    } catch {
      /* keep eval working on targets that refuse Page (chrome:// etc.) */
    }
    try {
      await chrome.debugger.sendCommand(target, "Runtime.enable", {});
    } catch {
      /* contexts are a convenience; createIsolatedWorld still works */
    }
    if (pageOk) domainsReady.add(tabId);
  }
  persistState();
  return target;
}

async function send(tabId, method, params) {
  const target = await debuggee(tabId);
  return chrome.debugger.sendCommand(target, method, params || {});
}

function withTimeout(promise, ms, label, tabId) {
  const limit = Number(ms) > 0 ? Number(ms) : 30000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const open = tabId !== undefined && pendingDialogs.has(tabId);
      reject(
        new Error(
          `${label} timed out after ${limit}ms` +
            (open ? ' (a JavaScript dialog is blocking the page - retry with dialog:"accept" or dialog:"dismiss")' : ""),
        ),
      );
    }, limit);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function evaluate(tabId, expression, opts = {}) {
  const target = await debuggee(tabId);
  const params = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
  if (opts.contextId) params.contextId = opts.contextId;
  const reply = await withTimeout(
    chrome.debugger.sendCommand(target, "Runtime.evaluate", params),
    opts.timeout || 30000,
    "Runtime.evaluate",
    tabId,
  );
  if (reply && reply.exceptionDetails) {
    const details = reply.exceptionDetails;
    throw new Error(
      (details.exception && details.exception.description) || details.text || "evaluation failed",
    );
  }
  const value = reply && reply.result ? reply.result.value : undefined;
  return value === undefined ? null : value;
}

function evaluateIn(tabId, expression, ctx) {
  const cmd = activeCmds.get(tabId);
  const timeout = Number((cmd && cmd.timeout) || 0) || 30000;
  return evaluate(tabId, expression, { contextId: ctx && ctx.contextId, timeout });
}

// ---- dialogs ----------------------------------------------------------------

function dialogPolicy(cmd) {
  const raw = String((cmd && cmd.dialog) || "accept").toLowerCase();
  return ["accept", "dismiss", "wait"].includes(raw) ? raw : "accept";
}

async function handleDialogOpening(tabId, params) {
  const activeCmd = typeof dialogCmdFor === "function" ? dialogCmdFor(tabId) : activeCmds.get(tabId) || null;
  const policy = dialogPolicy(activeCmd);
  const record = {
    tabId,
    type: params.type,
    message: params.message,
    url: params.url,
    policy,
    handled: "pending",
    ts: Date.now(),
  };
  dialogLog.push(record);
  if (dialogLog.length > 50) dialogLog.shift();
  pendingDialogs.set(tabId, record);
  if (policy === "wait") return; // caller answers it with {op:"dialog"}
  const accept = policy === "accept";
  try {
    await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
      accept,
      promptText: accept ? String((activeCmd && activeCmd.promptText) || params.defaultPrompt || "") : undefined,
    });
    record.handled = accept ? "accepted" : "dismissed";
    pendingDialogs.delete(tabId);
  } catch (err) {
    record.handled = `failed: ${String((err && err.message) || err)}`;
  }
}

// ---- frames -----------------------------------------------------------------

function contextMap(tabId) {
  if (!frameContexts.has(tabId)) frameContexts.set(tabId, new Map());
  return frameContexts.get(tabId);
}

async function resolveFrame(tabId, frameSelector) {
  const selector = String(frameSelector);
  const { root } = await send(tabId, "DOM.getDocument", { depth: -1, pierce: false });
  const owners = [];
  const walk = (node) => {
    const children = node.children || [];
    for (const child of children) {
      if (child.frameId) owners.push(child); // <iframe>/<frame> elements carry frameId
      walk(child);
    }
  };
  walk(root);
  for (const owner of owners) {
    let object;
    try {
      ({ object } = await send(tabId, "DOM.resolveNode", { nodeId: owner.nodeId }));
    } catch {
      continue;
    }
    let hit = null;
    try {
      const { result } = await send(tabId, "Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration:
          "function (sel) { try { return this.matches(sel); } catch (e) { return false; } }",
        arguments: [{ value: selector }],
        returnByValue: true,
      });
      hit = result && result.value;
    } catch {
      hit = false;
    }
    if (hit) return owner.frameId;
  }
  throw new Error(`no iframe matches ${selector}`);
}

async function frameChain(tabId, frameId) {
  const { frameTree } = await send(tabId, "Page.getFrameTree");
  const chain = [];
  const walk = (node, trail) => {
    const here = trail.concat(node.frame.id);
    if (node.frame.id === frameId) {
      chain.push(...here);
      return true;
    }
    for (const child of node.childFrames || []) {
      if (walk(child, here)) return true;
    }
    return false;
  };
  walk(frameTree, []);
  return chain;
}

// An iframe's own viewport starts at its border box inside the parent, so input
// coordinates need the offsets of every ancestor frame added up.
async function frameOffset(tabId, frameId) {
  const chain = await frameChain(tabId, frameId);
  let x = 0;
  let y = 0;
  for (let i = 1; i < chain.length; i += 1) {
    const { backendNodeId } = await send(tabId, "DOM.getFrameOwner", { frameId: chain[i] });
    const { object } = await send(tabId, "DOM.resolveNode", { backendNodeId });
    const { result } = await send(tabId, "Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration:
        "function () { const r = this.getBoundingClientRect(); return { x: r.left + this.clientLeft, y: r.top + this.clientTop }; }",
      returnByValue: true,
    });
    const local = result && result.value;
    x += Number(local && local.x) || 0;
    y += Number(local && local.y) || 0;
  }
  return { x, y };
}

async function frameContext(tabId, frameSelector) {
  const frameId = await resolveFrame(tabId, frameSelector);
  const known = contextMap(tabId).get(frameId);
  let contextId = known;
  if (!contextId) {
    const { executionContextId } = await send(tabId, "Page.createIsolatedWorld", {
      frameId,
      worldName: `hic-${Date.now()}`,
      grantUniveralAccess: false,
    });
    contextId = executionContextId;
    contextMap(tabId).set(frameId, contextId);
  }
  return { frameId, contextId, offset: await frameOffset(tabId, frameId) };
}

async function frameContextFor(tabId, cmd) {
  if (!cmd || cmd.frame === undefined || cmd.frame === null || cmd.frame === "") {
    return { frameId: null, contextId: null, offset: null };
  }
  return frameContext(tabId, cmd.frame);
}

// ---- geometry + input -------------------------------------------------------

function applyOffset(point, offset) {
  const x = Math.round(Number(point.x) + (offset ? offset.x : 0));
  const y = Math.round(Number(point.y) + (offset ? offset.y : 0));
  return { x, y };
}

function pointExpr(selector) {
  const sel = JSON.stringify(String(selector));
  return inPage(`
    const el = document.querySelector(${sel});
    if (!el) throw new Error("no element matches " + ${sel});
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (!hicStyleVisible(el)) throw new Error("element is not visible: " + ${sel});
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) throw new Error("element has zero size: " + ${sel});
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };`);
}

async function boxModelPoint(tabId, selector) {
  try {
    const { root } = await send(tabId, "DOM.getDocument", { depth: 1 });
    const { nodeId } = await send(tabId, "DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) return null;
    await send(tabId, "DOM.scrollIntoViewIfNeeded", { nodeId });
    const { model } = await send(tabId, "DOM.getBoxModel", { nodeId });
    const q = model && model.content;
    if (!q || q.length < 8) return null;
    return { x: (q[0] + q[2] + q[4] + q[6]) / 4, y: (q[1] + q[3] + q[5] + q[7]) / 4 };
  } catch {
    return null;
  }
}

async function elementPoint(tabId, ctx, selector) {
  try {
    const rect = await evaluateIn(tabId, pointExpr(selector), ctx);
    return applyOffset(rect, ctx.offset);
  } catch (err) {
    const box = await boxModelPoint(tabId, selector);
    if (box) return applyOffset(box, ctx.offset);
    throw err;
  }
}

// Chrome drops synthetic mouse input for a hidden tab, so input ops bring their
// target to the front first (opt out with activate:false).
async function ensureForeground(tab, cmd) {
  if (cmd && cmd.activate === false) return false;
  if (tab.active) return false;
  try {
    await chrome.tabs.update(tab.id, { active: true });
    return true;
  } catch {
    return false;
  }
}

async function mouseClick(tabId, point, opts = {}) {
  const clicks = Math.max(1, Number(opts.clicks || 1));
  const modifiers = Number(opts.modifiers || 0);
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    buttons: 0,
    modifiers,
    pointerType: "mouse",
  });
  for (let i = 1; i <= clicks; i += 1) {
    await send(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount: i,
      modifiers,
      pointerType: "mouse",
    });
    await send(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 0,
      clickCount: i,
      modifiers,
      pointerType: "mouse",
    });
  }
}

async function mouseHover(tabId, point) {
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    buttons: 0,
    pointerType: "mouse",
  });
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x + 1,
    y: point.y + 1,
    button: "none",
    buttons: 0,
    pointerType: "mouse",
  });
  await send(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "none",
    buttons: 0,
    pointerType: "mouse",
  });
}

// ---- network ----------------------------------------------------------------

function netState(tabId) {
  if (!networkState.has(tabId)) {
    networkState.set(tabId, { enabled: false, requests: new Map(), order: [], inflight: new Set() });
  }
  return networkState.get(tabId);
}

async function enableNetwork(tabId) {
  const st = netState(tabId);
  if (!st.enabled) {
    await send(tabId, "Network.enable", {});
    st.enabled = true;
  }
  return st;
}

function recordNetwork(tabId, method, params) {
  const st = netState(tabId);
  const p = params || {};
  const id = p.requestId;
  if (!id) return;
  if (method === "Network.requestWillBeSent") {
    st.inflight.add(id);
    const req = p.request || {};
    let postData = null;
    if (req.postData) {
      postData = String(req.postData);
    } else if (Array.isArray(req.postDataEntries)) {
      postData = req.postDataEntries
        .map((e) => (e && e.value !== undefined ? String(e.value) : ""))
        .join("");
    }
    st.requests.set(id, {
      requestId: id,
      url: req.url || "",
      method: req.method || "GET",
      type: p.type || null,
      status: null,
      mimeType: null,
      ts: Date.now(),
      hasPostData: !!postData,
      postData: postData ? postData.slice(0, 4000) : null,
      postTruncated: postData ? postData.length > 4000 : false,
      requestHeaders: req.headers ? Object.fromEntries(
        Object.entries(req.headers).slice(0, 40).map(([k, v]) => [k, String(v).slice(0, 300)]),
      ) : null,
    });
  } else if (method === "Network.responseReceived") {
    const rec = st.requests.get(id) || { requestId: id, ts: Date.now() };
    st.requests.set(id, {
      ...rec,
      url: (p.response && p.response.url) || rec.url,
      status: p.response ? p.response.status : null,
      mimeType: p.response ? p.response.mimeType : null,
      type: p.type || rec.type || null,
      received: Date.now(),
    });
  } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
    st.inflight.delete(id);
    if (method === "Network.loadingFailed") {
      const rec = st.requests.get(id) || { requestId: id, ts: Date.now() };
      st.requests.set(id, { ...rec, status: rec.status === null ? 0 : rec.status, failed: true });
    }
    return;
  } else {
    return;
  }
  if (!st.order.includes(id)) {
    st.order.push(id);
    if (st.order.length > 300) {
      const dead = st.order.shift();
      st.requests.delete(dead);
    }
  }
}

function matchingResponse(st, pattern) {
  let re;
  try {
    re = new RegExp(String(pattern));
  } catch (err) {
    throw new Error(`bad urlPattern regex: ${String((err && err.message) || err)}`);
  }
  const hits = [];
  for (const id of st.order) {
    const rec = st.requests.get(id);
    if (rec && rec.status !== null && rec.status !== undefined && re.test(rec.url || "")) hits.push(rec);
  }
  return hits;
}

async function waitForMatchingResponse(tabId, pattern, timeoutMs) {
  const st = await enableNetwork(tabId);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hits = matchingResponse(st, pattern);
    if (hits.length) return hits[hits.length - 1];
    if (Date.now() > deadline) {
      const seen = st.order
        .map((id) => st.requests.get(id))
        .filter((r) => r && r.url)
        .slice(-8)
        .map((r) => `${r.status || "?"} ${String(r.url).slice(0, 120)}`);
      throw new Error(
        `no response matching ${pattern} within ${timeoutMs}ms` + (seen.length ? `; recent: ${seen.join(" | ")}` : ""),
      );
    }
    await sleep(100);
  }
}

function b64ToText(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

async function responseBody(tabId, requestId) {
  const reply = await send(tabId, "Network.getResponseBody", { requestId });
  let body = reply.body || "";
  if (reply.base64Encoded) body = b64ToText(body);
  return body;
}

async function waitForNetworkIdle(tabId, timeoutMs) {
  const st = await enableNetwork(tabId);
  const started = Date.now();
  let idleSince = null;
  for (;;) {
    if (st.inflight.size === 0) {
      if (idleSince === null) idleSince = Date.now();
      if (Date.now() - idleSince >= 500) return { idleMs: Date.now() - idleSince, requests: st.order.length };
    } else {
      idleSince = null;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`network did not go idle within ${timeoutMs}ms (${st.inflight.size} requests in flight)`);
    }
    await sleep(100);
  }
}

// ---- accessibility refs -----------------------------------------------------

const AX_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "tab",
  "menuitem",
  "heading",
  "switch",
  "slider",
  "spinbutton",
  "option",
  "treeitem",
]);

async function refObject(tabId, ref) {
  const map = refs.get(tabId);
  const backendNodeId = map && map.get(String(ref));
  if (!backendNodeId) throw new Error(`unknown ref ${ref} - call {op:"snapshot"} first`);
  const { object } = await send(tabId, "DOM.resolveNode", { backendNodeId });
  return { backendNodeId, objectId: object.objectId };
}

async function callOnRef(tabId, objectId, functionDeclaration, args, what) {
  const reply = await send(tabId, "Runtime.callFunctionOn", {
    objectId,
    functionDeclaration,
    arguments: (args || []).map((value) => ({ value })),
    returnByValue: true,
  });
  if (reply && reply.exceptionDetails) {
    const details = reply.exceptionDetails;
    throw new Error(
      (details.exception && details.exception.description) || details.text || `${what} failed`,
    );
  }
  const value = reply && reply.result ? reply.result.value : undefined;
  return value === undefined ? null : value;
}

async function refPoint(tabId, objectId) {
  const rect = await callOnRef(
    tabId,
    objectId,
    "function () { this.scrollIntoView({ block: 'center', inline: 'center' }); const r = this.getBoundingClientRect(); if (!r.width && !r.height) throw new Error('element has zero size'); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; }",
    [],
    "ref geometry",
  );
  return applyOffset(rect, null);
}

// ---- emulation --------------------------------------------------------------

function emulationApplied(tabId) {
  if (!emulationState.has(tabId)) emulationState.set(tabId, new Set());
  return emulationState.get(tabId);
}

async function resetEmulation(tabId) {
  const applied = emulationApplied(tabId);
  const done = [];
  const attempt = async (label, fn) => {
    try {
      await fn();
      applied.delete(label);
      done.push(label);
    } catch {
      /* nothing was applied or Chrome refused the reset */
    }
  };
  if (applied.has("viewport")) await attempt("viewport", () => send(tabId, "Emulation.clearDeviceMetricsOverride"));
  if (applied.has("touch")) await attempt("touch", () => send(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false }));
  if (applied.has("orientation")) await attempt("orientation", () => send(tabId, "Emulation.clearScreenOrientationOverride"));
  if (applied.has("ua")) await attempt("ua", () => send(tabId, "Network.setUserAgentOverride", { userAgent: "" }));
  if (applied.has("headers")) await attempt("headers", () => send(tabId, "Network.setExtraHTTPHeaders", { headers: {} }));
  if (applied.has("geo")) await attempt("geo", () => send(tabId, "Emulation.clearGeolocationOverride"));
  if (applied.has("timezone")) await attempt("timezone", () => send(tabId, "Emulation.setTimezoneOverride", { timezoneId: "" }));
  if (applied.has("locale")) await attempt("locale", () => send(tabId, "Emulation.setLocaleOverride", { locale: "" }));
  return done;
}

// ---- detach hygiene ---------------------------------------------------------

function clearTabState(tabId) {
  attached.delete(tabId);
  domainsReady.delete(tabId);
  domainAttempted.delete(tabId);
  frameContexts.delete(tabId);
  loadWaiters.delete(tabId);
  refs.delete(tabId);
  networkState.delete(tabId);
  emulationState.delete(tabId);
  lastUsed.delete(tabId);
  pendingDialogs.delete(tabId);
  consoleLog.delete(tabId);
  fetchState.delete(tabId);
  perfState.delete(tabId);
  activeCmds.delete(tabId);
  persistState();
}

function recordConsole(tabId, params) {
  const p = params || {};
  const args = (p.args || []).map((a) => {
    if (a.value !== undefined) return a.value;
    if (a.description) return a.description;
    if (a.preview && a.preview.description) return a.preview.description;
    return String(a.type || "?");
  });
  const list = consoleLog.get(tabId) || [];
  list.push({
    ts: Date.now(),
    type: p.type || "log",
    text: args.map(String).join(" "),
    args,
    url: p.stackTrace && p.stackTrace.callFrames && p.stackTrace.callFrames[0] ? p.stackTrace.callFrames[0].url : null,
  });
  if (list.length > 200) list.splice(0, list.length - 200);
  consoleLog.set(tabId, list);
}

function flattenFrameTree(node, parentId = null, out = []) {
  if (!node || !node.frame) return out;
  const frame = node.frame;
  out.push({
    id: frame.id,
    parentId: frame.parentId || parentId || null,
    url: frame.url || null,
    name: frame.name || null,
  });
  for (const child of node.childFrames || []) flattenFrameTree(child, frame.id, out);
  return out;
}

chrome.tabs.onRemoved.addListener((tabId) => clearTabState(tabId));

setInterval(async () => {
  const now = Date.now();
  for (const tabId of Array.from(attached)) {
    if (now - (lastUsed.get(tabId) || 0) < IDLE_DETACH_MS) continue;
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      /* already gone */
    }
    clearTabState(tabId);
  }
}, 20000);

// ---- downloads --------------------------------------------------------------
// chrome.debugger attaches to a *tab*, and Chrome refuses browser-level commands
// there ("Cannot not access browser-level commands"), so Browser.setDownloadBehavior
// and Browser.downloadWillBegin/Progress are unreachable. chrome.downloads is the
// only honest route from an extension: it reports filename/state/bytes and can veto
// a download through onDeterminingFilename.

const DOWNLOADS = { allow: true, dir: null, items: new Map() };

function trackDownload(item) {
  if (!item || item.id === undefined) return;
  const prev = DOWNLOADS.items.get(item.id) || {};
  const filename = item.filename || prev.path || null;
  DOWNLOADS.items.set(item.id, {
    guid: String(item.id),
    id: item.id,
    url: item.url || prev.url || null,
    suggestedFilename: filename ? String(filename).split(/[\\/]/).pop() : prev.suggestedFilename || null,
    path: filename,
    state: item.state || prev.state || "in_progress",
    receivedBytes: typeof item.bytesReceived === "number" ? item.bytesReceived : prev.receivedBytes || 0,
    totalBytes: typeof item.totalBytes === "number" ? item.totalBytes : prev.totalBytes || 0,
    started: prev.started || Date.now(),
  });
}

if (chrome.downloads) {
  chrome.downloads.onCreated.addListener((item) => trackDownload(item));
  chrome.downloads.onChanged.addListener((delta) => {
    const rec = DOWNLOADS.items.get(delta.id) || { id: delta.id };
    trackDownload({
      ...rec,
      filename: delta.filename ? delta.filename.current : rec.path,
      state: delta.state ? delta.state.current : rec.state,
      bytesReceived: delta.bytesReceived ? delta.bytesReceived.current : rec.receivedBytes,
      totalBytes: delta.totalBytes ? delta.totalBytes.current : rec.totalBytes,
    });
  });
  if (chrome.downloads.onDeterminingFilename) {
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
      if (!DOWNLOADS.allow) {
        suggest({ cancel: true });
        return;
      }
      // Chrome only accepts a path relative to the default download directory;
      // an absolute dir is refused, so we place files into a subfolder instead.
      if (DOWNLOADS.dir) {
        const base = String(item.filename || "").split(/[\\/]/).pop() || "download";
        suggest({ filename: `${DOWNLOADS.dir.replace(/^[\\/]+|[\\/]+$/g, "")}/${base}` });
        return;
      }
      suggest();
    });
    persistState();
  }
}

const dirName = (p) => (p ? String(p).replace(/[\\/][^\\/]*$/, "") : null);

// ---- load waiting -----------------------------------------------------------

function fireLoad(tabId) {
  const waiters = loadWaiters.get(tabId);
  if (!waiters) return;
  for (const done of Array.from(waiters)) done("loadEventFired");
}

function waitForLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let finished = false;
    const waiters = loadWaiters.get(tabId) || new Set();
    loadWaiters.set(tabId, waiters);
    const done = (how) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearInterval(poll);
      waiters.delete(done);
      if (!waiters.size) loadWaiters.delete(tabId);
      resolve(how);
    };
    const timer = setTimeout(() => done("timeout"), timeoutMs);
    // Fallback for same-document navigations and pages whose load event Chrome
    // coalesces: ask the tab for status + readyState until both say complete.
    const poll = setInterval(async () => {
      if (finished) return;
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status && tab.status !== "complete") return;
        const state = await evaluate(tabId, "document.readyState", { timeout: 2000 });
        if (state === "complete") done("readyState");
      } catch {
        /* mid-navigation: the old context is gone, keep polling */
      }
    }, 300);
    waiters.add(done);
  });
}

// ---- fetch interception -----------------------------------------------------
// Fetch.requestPaused hands every matching request to us before it leaves the
// browser: we can observe it (with its body), continue it with rewritten headers,
// fulfill it from a stub, or fail it. Auth challenges surface here too; they are
// answered "Default" so Chrome shows its own credential prompt (manual entry -
// secrets never pass through the bridge).

function fetchSt(tabId) {
  if (!fetchState.has(tabId)) {
    fetchState.set(tabId, {
      enabled: false,
      patterns: [],
      hold: false,
      handleAuth: false,
      stubs: [],
      paused: new Map(), // requestId -> record
      order: [],
      auth: [],
    });
  }
  return fetchState.get(tabId);
}

function fetchPatternMatch(st, url) {
  for (const stub of st.stubs) {
    try {
      if (new RegExp(String(stub.urlPattern)).test(url)) return stub;
    } catch {
      /* bad stub regex - skip */
    }
  }
  return null;
}

function capHeaders(headers) {
  if (!headers || typeof headers !== "object") return null;
  return Object.fromEntries(
    Object.entries(headers).slice(0, 40).map(([k, v]) => [k, String(v).slice(0, 300)]),
  );
}

async function recordFetchPaused(tabId, params) {
  const st = fetchSt(tabId);
  const req = params.request || {};
  const record = {
    requestId: params.requestId,
    url: req.url || "",
    method: req.method || "GET",
    stage: params.responseStatusCode ? "Response" : "Request",
    headers: capHeaders(req.headers),
    hasPostData: !!req.postData,
    postData: req.postData ? String(req.postData).slice(0, 4000) : null,
    ts: Date.now(),
  };
  st.paused.set(record.requestId, record);
  st.order.push(record.requestId);
  if (st.order.length > 100) {
    const dead = st.order.shift();
    st.paused.delete(dead);
  }
  const stub = fetchPatternMatch(st, record.url);
  try {
    if (stub) {
      await chrome.debugger.sendCommand({ tabId }, "Fetch.fulfillRequest", {
        requestId: record.requestId,
        responseCode: Number(stub.responseCode || 200),
        responseHeaders: Object.entries(stub.headers || { "content-type": "application/json" }).map(
          ([name, value]) => ({ name, value: String(value) }),
        ),
        body: btoa(unescape(encodeURIComponent(String(stub.body ?? "")))),
      });
      record.handled = "fulfilled(stub)";
    } else if (st.hold) {
      record.handled = "held";
    } else {
      await chrome.debugger.sendCommand({ tabId }, "Fetch.continueRequest", {
        requestId: record.requestId,
      });
      record.handled = "continued";
    }
  } catch (err) {
    record.handled = `failed: ${String((err && err.message) || err)}`;
  }
}

async function recordFetchAuth(tabId, params) {
  const st = fetchSt(tabId);
  const challenge = {
    requestId: params.requestId,
    url: (params.request && params.request.url) || "",
    origin: params.authChallenge ? params.authChallenge.origin : null,
    scheme: params.authChallenge ? params.authChallenge.scheme : null,
    realm: params.authChallenge ? params.authChallenge.realm : null,
    ts: Date.now(),
  };
  st.auth.push(challenge);
  if (st.auth.length > 50) st.auth.shift();
  // "Default" defers to Chrome: it shows its own HTTP-auth prompt (or uses
  // cached credentials). Credentials never transit the bridge.
  try {
    await chrome.debugger.sendCommand({ tabId }, "Fetch.continueWithAuth", {
      requestId: params.requestId,
      authChallengeResponse: { response: "Default" },
    });
    challenge.handled = "default(browser prompt)";
  } catch (err) {
    challenge.handled = `failed: ${String((err && err.message) || err)}`;
  }
}

// ---- debugger events --------------------------------------------------------

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId === undefined) return;
  clearTabState(source.tabId);
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (method === "Page.javascriptDialogOpening") {
    handleDialogOpening(tabId, params || {});
    return;
  }
  if (method === "Page.loadEventFired") {
    fireLoad(tabId);
    return;
  }
  if (method === "Runtime.executionContextCreated") {
    const ctx = params && params.context;
    const frameId = ctx && ctx.auxData && ctx.auxData.frameId;
    if (!ctx || !ctx.id || !frameId) return;
    const map = contextMap(tabId);
    // Prefer the page's own world so eval sees page globals; fall back to whatever came first.
    if (!map.has(frameId) || (ctx.auxData.isDefault && map.get(frameId) !== ctx.id)) map.set(frameId, ctx.id);
    return;
  }
  if (method === "Runtime.executionContextDestroyed") {
    const dead = params && params.executionContextId;
    const map = frameContexts.get(tabId);
    if (!map || !dead) return;
    for (const [frameId, id] of Array.from(map.entries())) if (id === dead) map.delete(frameId);
    return;
  }
  if (method === "Runtime.executionContextsCleared") {
    frameContexts.delete(tabId);
    return;
  }
  if (method === "Runtime.consoleAPICalled") {
    recordConsole(tabId, params || {});
    return;
  }
  if (method.startsWith("Network.")) {
    recordNetwork(tabId, method, params || {});
    return;
  }
  if (method === "Fetch.requestPaused") {
    recordFetchPaused(tabId, params || {});
    return;
  }
  if (method === "Fetch.authRequired") {
    recordFetchAuth(tabId, params || {});
    return;
  }
  if (method === "Browser.downloadWillBegin" || method === "Browser.downloadProgress") {
    // Browser-level events never reach a tab-attached session (Chrome 159); see the
    // downloads section for the chrome.downloads route that is actually used.
    return;
  }
});

// ---- config -----------------------------------------------------------------

async function config() {
  const { hic = {} } = await chrome.storage.local.get("hic");
  return {
    base: String(hic.base || DEFAULT_BASE).replace(/\/+$/, ""),
    token: String(hic.token || ""),
  };
}

function normUrl(url) {
  const s = String(url || "").trim();
  if (!s) throw new Error("url is required");
  return /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
}

async function setBadge(text) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color: text === "on" ? "#2f7d32" : "#8a6d3b" });
  } catch {
    /* badge is cosmetic */
  }
}

async function targetTab(tabId) {
  if (tabId !== undefined && tabId !== null) return chrome.tabs.get(tabId);
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tabs.length) tabs = await chrome.tabs.query({ active: true });
  if (!tabs.length) throw new Error("no active tab - open a page or pass tabId");
  return tabs[0];
}

// ---- target resolution (selector string or {by, value}) ---------------------

function locateSelectorExpr(by, value, tag, nth) {
  const args = [
    JSON.stringify(String(by)),
    JSON.stringify(String(value)),
    tag ? JSON.stringify(String(tag)) : "null",
    String(Number(nth) || 0),
  ];
  return inPage(`
    const el = hicLocate(${args.join(", ")});
    if (!el) return null;
    const mark = "hic-" + Math.random().toString(36).slice(2);
    el.setAttribute("data-hic-loc", mark);
    return '[data-hic-loc="' + mark + '"]';`);
}

async function resolveTarget(tabId, cmd, ctx) {
  if (cmd.selector !== undefined && cmd.selector !== null && cmd.selector !== "") return String(cmd.selector);
  if (cmd.ref) {
    // A stable ref becomes a one-shot CSS anchor so every op can share one path.
    const { objectId } = await refObject(tabId, cmd.ref);
    return callOnRef(
      tabId,
      objectId,
      "function () { const mark = 'hic-' + Math.random().toString(36).slice(2); this.setAttribute('data-hic-loc', mark); return '[data-hic-loc=\"' + mark + '\"]'; }",
      [],
      "ref anchor",
    );
  }
  if (cmd.by !== undefined && (cmd.value !== undefined || cmd.text !== undefined)) {
    const value = cmd.value !== undefined ? cmd.value : cmd.text;
    const selector = await evaluateIn(
      tabId,
      locateSelectorExpr(cmd.by, value, cmd.tag, cmd.nth),
      ctx,
    );
    if (!selector) throw new Error(`no element matches ${cmd.by}=${value}${cmd.nth ? ` (nth ${cmd.nth})` : ""}`);
    return selector;
  }
  throw new Error("need selector, ref, or by+value (by: text|role|label|placeholder; optional nth)");
}

function findFrameDocument(root, frameId) {
  let found = null;
  const walk = (node) => {
    if (found) return;
    if (node.frameId === frameId && node.nodeName === "#document") {
      found = node;
      return;
    }
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return found;
}

async function findNode(tabId, selector, frameSelector) {
  const { root } = await send(tabId, "DOM.getDocument", { depth: -1, pierce: false });
  let scope = root.nodeId;
  let frameId = null;
  if (frameSelector) {
    frameId = await resolveFrame(tabId, frameSelector);
    const doc = findFrameDocument(root, frameId);
    if (!doc) throw new Error(`could not locate the document of frame ${frameSelector}`);
    scope = doc.nodeId;
  }
  const { nodeId } = await send(tabId, "DOM.querySelector", { nodeId: scope, selector });
  if (!nodeId) throw new Error(`no element matches ${selector}${frameSelector ? ` inside ${frameSelector}` : ""}`);
  const { node } = await send(tabId, "DOM.describeNode", { nodeId });
  return { nodeId, backendNodeId: node.backendNodeId, frameId };
}

// ---- ops --------------------------------------------------------------------

const OPS = {
  async ping() {
    return { version: chrome.runtime.getManifest().version, name: chrome.runtime.getManifest().name };
  },

  // Lets a caller hot-apply edited extension files: answer first, then reload.
  async reload() {
    setTimeout(() => chrome.runtime.reload(), 250);
    return { reloading: true };
  },

  async tabs() {
    const list = await chrome.tabs.query({});
    return list.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: t.active,
      pinned: t.pinned,
      windowId: t.windowId,
    }));
  },

  async active() {
    const t = await targetTab();
    return { id: t.id, title: t.title, url: t.url, windowId: t.windowId };
  },

  async navigate(cmd) {
    const url = normUrl(cmd.url);
    const tab = await targetTab(cmd.tabId);
    await debuggee(tab.id); // Page.enable, so loadEventFired is delivered
    if (cmd.wait === false) {
      await chrome.tabs.update(tab.id, { url });
      return { tabId: tab.id, url, loaded: false };
    }
    const timeout = Number(cmd.timeout || 15000);
    const pending = waitForLoad(tab.id, timeout);
    await chrome.tabs.update(tab.id, { url });
    const how = await pending;
    let finalUrl = url;
    try {
      const fresh = await chrome.tabs.get(tab.id);
      finalUrl = fresh.url || url;
    } catch {
      /* keep the requested url */
    }
    return { tabId: tab.id, url: finalUrl, loaded: how !== "timeout", how };
  },

  async open(cmd) {
    const tab = await chrome.tabs.create({ url: normUrl(cmd.url), active: cmd.active !== false });
    return { tabId: tab.id, url: tab.url };
  },

  async close(cmd) {
    const tab = await targetTab(cmd.tabId);
    await chrome.tabs.remove(tab.id);
    return { closed: tab.id };
  },

  async activate(cmd) {
    const tab = await targetTab(cmd.tabId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return { activated: tab.id };
  },

  async eval(cmd) {
    const tab = await targetTab(cmd.tabId);
    const ctx = await frameContextFor(tab.id, cmd);
    const value = await evaluateIn(tab.id, String(cmd.code ?? cmd.expression ?? ""), ctx);
    return { tabId: tab.id, value, frame: ctx.frameId || null };
  },

  async cdp(cmd) {
    const tab = await targetTab(cmd.tabId);
    const target = await debuggee(tab.id);
    const reply = await chrome.debugger.sendCommand(target, String(cmd.method), cmd.params || {});
    return { tabId: tab.id, reply };
  },

  // Trusted click / double click / hover: real mouse input at the element centre.
  async click(cmd) {
    const tab = await targetTab(cmd.tabId);
    const clicks = Number(cmd.clicks || 1);
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      const point = await refPoint(tab.id, objectId);
      const activated = await ensureForeground(tab, cmd);
      await mouseClick(tab.id, point, { clicks, modifiers: modifierMask(cmd.modifiers) });
      return { tabId: tab.id, clicked: true, via: "cdp", ref: String(cmd.ref), point, activated };
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = await resolveTarget(tab.id, cmd, ctx);
    try {
      const point = await elementPoint(tab.id, ctx, selector);
      const activated = await ensureForeground(tab, cmd);
      await mouseClick(tab.id, point, { clicks, modifiers: modifierMask(cmd.modifiers) });
      return { tabId: tab.id, clicked: true, via: "cdp", point, selector, activated, frame: ctx.frameId || null };
    } catch (err) {
      // Fallback only: pages that ignore synthetic input still get a DOM click.
      const sel = JSON.stringify(selector);
      const expr = inPage(`
        const el = document.querySelector(${sel});
        if (!el) throw new Error("no element matches " + ${sel});
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return true;`);
      const value = await evaluateIn(tab.id, expr, ctx);
      return {
        tabId: tab.id,
        clicked: value,
        via: "dom",
        selector,
        frame: ctx.frameId || null,
        fallbackReason: String((err && err.message) || err),
      };
    }
  },

  async dblclick(cmd) {
    return OPS.click({ ...cmd, clicks: 2 });
  },

  async hover(cmd) {
    const tab = await targetTab(cmd.tabId);
    let point;
    let selector = null;
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      point = await refPoint(tab.id, objectId);
    } else {
      const ctx = await frameContextFor(tab.id, cmd);
      selector = await resolveTarget(tab.id, cmd, ctx);
      point = await elementPoint(tab.id, ctx, selector);
    }
    const activated = await ensureForeground(tab, cmd);
    await mouseHover(tab.id, point);
    return { tabId: tab.id, hovered: true, point, selector, ref: cmd.ref ? String(cmd.ref) : null, activated };
  },

  // Real key events: Enter/Tab/Escape work on things el.click() cannot reach.
  async press(cmd) {
    const tab = await targetTab(cmd.tabId);
    const modifiers = modifierMask(cmd.modifiers);
    const raw = cmd.key !== undefined ? [cmd.key] : Array.isArray(cmd.keys) ? cmd.keys : [];
    if (!raw.length) throw new Error("press needs key (e.g. Enter) or keys: [...]");
    const activated = await ensureForeground(tab, cmd);
    const pressed = [];
    for (const name of raw) {
      const k = keyDescriptor(name);
      const text = modifiers & (MODIFIERS_TEXT_BLOCK) ? undefined : k.text;
      const common = {
        key: k.key,
        code: k.code || undefined,
        windowsVirtualKeyCode: k.vk,
        nativeVirtualKeyCode: k.vk,
        modifiers,
      };
      await send(tab.id, "Input.dispatchKeyEvent", {
        type: "keyDown",
        ...common,
        ...(text ? { text, unmodifiedText: text } : {}),
      });
      await send(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", ...common });
      pressed.push(name);
    }
    return { tabId: tab.id, pressed, modifiers, activated };
  },

  // Types text into whatever is focused (or into the given element first).
  async type(cmd) {
    const tab = await targetTab(cmd.tabId);
    const text = String(cmd.text ?? "");
    const activated = await ensureForeground(tab, cmd);
    if (cmd.selector || cmd.by) {
      const ctx = await frameContextFor(tab.id, cmd);
      const selector = await resolveTarget(tab.id, cmd, ctx);
      const point = await elementPoint(tab.id, ctx, selector).catch(() => null);
      if (point) await mouseClick(tab.id, point, { clicks: 1 });
      else await evaluateIn(tab.id, inPage(`const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.focus(); return true;`), ctx);
    }
    if (!text) return { tabId: tab.id, typed: 0, via: "none", activated };
    if (cmd.perChar) {
      for (const ch of text) {
        const k = keyDescriptor(ch);
        await send(tab.id, "Input.dispatchKeyEvent", {
          type: "keyDown",
          key: k.key,
          code: k.code || undefined,
          windowsVirtualKeyCode: k.vk,
          nativeVirtualKeyCode: k.vk,
          text: k.text,
          unmodifiedText: k.text,
        });
        await send(tab.id, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key: k.key,
          code: k.code || undefined,
          windowsVirtualKeyCode: k.vk,
          nativeVirtualKeyCode: k.vk,
        });
      }
      return { tabId: tab.id, typed: text.length, via: "keys", activated };
    }
    await send(tab.id, "Input.insertText", { text });
    return { tabId: tab.id, typed: text.length, via: "insertText", activated };
  },

  // Trusted fill: click to focus, select-all + erase with real keys, then
  // Input.insertText. React/Vue controlled inputs see genuine input events, so
  // no native-setter tricks are needed. DOM value assignment remains a fallback.
  async fill(cmd) {
    const tab = await targetTab(cmd.tabId);
    const text = String(cmd.text ?? "");
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = await resolveTarget(tab.id, cmd, ctx);
    const activated = await ensureForeground(tab, cmd);
    const readBack = inPage(`
      const el = document.querySelector(${JSON.stringify(selector)});
      return el ? ("value" in el ? el.value : el.textContent) : null;`);
    try {
      const point = await elementPoint(tab.id, ctx, selector);
      await mouseClick(tab.id, point, { clicks: 1 });
      // macOS uses Meta for select-all; everywhere else Ctrl. Ctrl+A on macOS
      // would move the caret to line start instead of selecting.
      const isMac = /mac/i.test(String((cmd.platform || "")).toLowerCase())
        ? true
        : /Mac/.test((await evaluateIn(tab.id, "navigator.platform", ctx)) || "");
      const mod = isMac ? 4 : 2;
      await send(tab.id, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: mod,
      });
      await send(tab.id, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "a",
        code: "KeyA",
        windowsVirtualKeyCode: 65,
        nativeVirtualKeyCode: 65,
        modifiers: mod,
      });
      await send(tab.id, "Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      await send(tab.id, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Backspace",
        code: "Backspace",
        windowsVirtualKeyCode: 8,
        nativeVirtualKeyCode: 8,
      });
      if (text) await send(tab.id, "Input.insertText", { text });
      const value = await evaluateIn(tab.id, readBack, ctx);
      return {
        tabId: tab.id,
        value,
        selector,
        via: "trusted",
        activated,
        frame: ctx.frameId || null,
      };
    } catch (err) {
      // Fallback: DOM write through the native value setter (React-safe) + events.
      const sel = JSON.stringify(selector);
      const expr = inPage(`
        const el = document.querySelector(${sel});
        if (!el) throw new Error("no element matches " + ${sel});
        const text = ${JSON.stringify(text)};
        el.focus();
        if ("value" in el) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value");
          if (setter && setter.set) setter.set.call(el, text);
          else el.value = text;
        } else if (el.isContentEditable) el.textContent = text;
        else throw new Error("element is not fillable");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return "value" in el ? el.value : el.textContent;`);
      const value = await evaluateIn(tab.id, expr, ctx);
      return {
        tabId: tab.id,
        value,
        selector,
        via: "dom",
        fallbackReason: String((err && err.message) || err),
        frame: ctx.frameId || null,
      };
    }
  },

  async text(cmd) {
    const tab = await targetTab(cmd.tabId);
    const limit = Number(cmd.limit || 4000);
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      const value = await callOnRef(tab.id, objectId, "function () { return this.innerText; }", [], "ref text");
      return { tabId: tab.id, text: typeof value === "string" ? value.slice(0, limit) : value, ref: String(cmd.ref) };
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = cmd.selector || cmd.by ? await resolveTarget(tab.id, cmd, ctx) : null;
    const expr = selector
      ? inPage(`const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.innerText : null;`)
      : `document.body ? document.body.innerText : ""`;
    const value = await evaluateIn(tab.id, expr, ctx);
    return { tabId: tab.id, text: typeof value === "string" ? value.slice(0, limit) : value };
  },

  async html(cmd) {
    const tab = await targetTab(cmd.tabId);
    const limit = Number(cmd.limit || 8000);
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      const value = await callOnRef(tab.id, objectId, "function () { return this.outerHTML; }", [], "ref html");
      return { tabId: tab.id, html: typeof value === "string" ? value.slice(0, limit) : value, ref: String(cmd.ref) };
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = cmd.selector || cmd.by ? await resolveTarget(tab.id, cmd, ctx) : null;
    const expr = selector
      ? inPage(`const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.outerHTML : null;`)
      : `document.documentElement.outerHTML`;
    const value = await evaluateIn(tab.id, expr, ctx);
    return { tabId: tab.id, html: typeof value === "string" ? value.slice(0, limit) : value };
  },

  // Presence is not enough when the caller asked for content: honour textContains,
  // visible/state, and keep polling until the deadline. Target by selector, ref,
  // or semantic locator (by+value[+nth]).
  async waitFor(cmd) {
    const tab = await targetTab(cmd.tabId);
    const timeout = Number(cmd.timeout || 10000);
    let idle = null;
    if (cmd.networkIdle) {
      idle = await waitForNetworkIdle(tab.id, timeout);
      if (!cmd.selector && !cmd.by && !cmd.ref && cmd.textContains === undefined && !cmd.state) {
        return { tabId: tab.id, found: true, networkIdle: idle };
      }
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = cmd.selector || cmd.by || cmd.ref ? await resolveTarget(tab.id, cmd, ctx) : null;
    const hasText = cmd.textContains !== undefined && cmd.textContains !== null;
    const textContains = hasText ? String(cmd.textContains) : null;
    const visible = !!cmd.visible;
    const state = cmd.state ? String(cmd.state) : null;
    const caseSensitive = cmd.caseSensitive !== false;
    if (!selector && !hasText && !state) throw new Error("waitFor needs selector and/or textContains and/or state");
    const sel = selector ? JSON.stringify(selector) : "null";
    const text = textContains === null ? "null" : JSON.stringify(caseSensitive ? textContains : textContains.toLowerCase());
    const stateLit = state ? JSON.stringify(state) : "null";
    const expr = inPage(`
      const deadline = Date.now() + ${timeout};
      const wantText = ${text};
      const wantVisible = ${visible ? "true" : "false"};
      const wantState = ${stateLit};
      const caseSensitive = ${caseSensitive ? "true" : "false"};
      for (;;) {
        const el = ${sel} ? document.querySelector(${sel}) : (document.body || null);
        let ok = !!el || wantState === "hidden" || wantState === "attached";
        if (ok && wantVisible) ok = hicStyleVisible(el);
        if (ok && wantState !== null) ok = hicStateOk(el, wantState);
        if (ok && wantText !== null && el) {
          const hay = String((el.innerText || "") + "\\n" + (el.textContent || ""));
          ok = caseSensitive ? hay.indexOf(wantText) >= 0 : hay.toLowerCase().indexOf(wantText) >= 0;
        }
        if (ok) return true;
        if (Date.now() > deadline) {
          const where = ${sel} ? ${sel} : "document";
          throw new Error("timeout waiting for " + where + (wantText !== null ? " to contain " + JSON.stringify(wantText) : "") + (wantVisible ? " (visible)" : "") + (wantState !== null ? " (state " + wantState + ")" : ""));
        }
        await new Promise((r) => setTimeout(r, 100));
      }`);
    return {
      tabId: tab.id,
      found: await evaluateIn(tab.id, expr, ctx),
      networkIdle: idle,
      state,
      frame: ctx.frameId || null,
    };
  },

  // Visible-tab capture stays the default. fullPage and selector use CDP so the
  // shot can be taller than the window (captureBeyondViewport).
  async shot(cmd) {
    const tab = await targetTab(cmd.tabId);
    if (cmd.fullPage || cmd.selector || cmd.ref) {
      let clip = null;
      if (cmd.ref) {
        const { objectId } = await refObject(tab.id, cmd.ref);
        const box = await callOnRef(
          tab.id,
          objectId,
          "function () { this.scrollIntoView({ block: 'center' }); const r = this.getBoundingClientRect(); return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height }; }",
          [],
          "shot geometry",
        );
        clip = { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 };
      } else if (cmd.selector) {
        const sel = String(cmd.selector);
        const { root } = await send(tab.id, "DOM.getDocument", { depth: 1 });
        const { nodeId } = await send(tab.id, "DOM.querySelector", { nodeId: root.nodeId, selector: sel });
        if (!nodeId) throw new Error(`no element matches ${sel}`);
        await send(tab.id, "DOM.scrollIntoViewIfNeeded", { nodeId });
        const { model } = await send(tab.id, "DOM.getBoxModel", { nodeId });
        const q = (model && (model.content || model.border)) || null;
        if (!q || q.length < 8) throw new Error(`no box model for ${sel}`);
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        clip = {
          x: Math.min(...xs),
          y: Math.min(...ys),
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
          scale: 1,
        };
      } else {
        const { cssContentSize } = await send(tab.id, "Page.getLayoutMetrics");
        const max = 16384;
        clip = {
          x: 0,
          y: 0,
          width: Math.min(Math.ceil(cssContentSize.width), max),
          height: Math.min(Math.ceil(cssContentSize.height), max),
          scale: 1,
        };
      }
      if (!clip || !(clip.width > 0) || !(clip.height > 0)) throw new Error("nothing to capture for that clip");
      const reply = await send(tab.id, "Page.captureScreenshot", {
        format: String(cmd.format || "png"),
        captureBeyondViewport: true,
        clip,
        fromSurface: true,
      });
      const dataUrl = `data:image/${String(cmd.format || "png")};base64,${reply.data}`;
      return { tabId: tab.id, url: tab.url, mode: cmd.ref ? "ref" : cmd.selector ? "selector" : "fullPage", clip, dataUrl };
    }
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    return { tabId: tab.id, url: tab.url, mode: "visible", dataUrl };
  },

  // Locators: text / role / label / placeholder -> candidates with a CSS path.
  async find(cmd) {
    const tab = await targetTab(cmd.tabId);
    const ctx = await frameContextFor(tab.id, cmd);
    const by = String(cmd.by || "text");
    const value = cmd.value !== undefined ? cmd.value : cmd.text;
    if (value === undefined) throw new Error("find needs value (or text)");
    const limit = Number(cmd.limit || 20);
    const args = [JSON.stringify(by), JSON.stringify(String(value)), cmd.tag ? JSON.stringify(String(cmd.tag)) : "null", String(limit)];
    const expr = inPage(`
      const hits = hicLocateAll(${args.join(", ")});
      return hits.map((el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          text: hicNorm(el.innerText || el.value || el.getAttribute("aria-label") || "").slice(0, 200),
          role: hicRole(el) || null,
          name: hicName(el) || null,
          rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
          visible: hicStyleVisible(el),
          selector: hicCssPath(el),
        };
      });`);
    const hits = await evaluateIn(tab.id, expr, ctx);
    const list = Array.isArray(hits) ? hits : [];
    return { tabId: tab.id, by, value: String(value), count: list.length, hits: list, frame: ctx.frameId || null };
  },

  // Sets real files on a file input (no dialog involved).
  async upload(cmd) {
    const tab = await targetTab(cmd.tabId);
    const files = (Array.isArray(cmd.files) ? cmd.files : [cmd.files]).filter(Boolean).map(String);
    if (!files.length) throw new Error("upload needs files: ['/abs/path']");
    const ctx = await frameContextFor(tab.id, cmd);
    let selector = cmd.selector ? String(cmd.selector) : null;
    if (!selector) {
      if (cmd.by === undefined) throw new Error("upload needs selector, or by+value");
      selector = await resolveTarget(tab.id, cmd, ctx);
    }
    const node = await findNode(tab.id, selector, cmd.frame);
    await send(tab.id, "DOM.setFileInputFiles", { files, backendNodeId: node.backendNodeId });
    return { tabId: tab.id, files, selector, nodeId: node.nodeId, backendNodeId: node.backendNodeId, frame: node.frameId };
  },

  // Configure + report downloads. Chrome owns the absolute download folder, but
  // onDeterminingFilename can route new downloads into a subfolder of it (`dir`),
  // and `allow:false` vetoes them entirely.
  async downloads(cmd) {
    const tab = await targetTab(cmd.tabId);
    const configure = cmd.allow !== undefined || cmd.dir !== undefined;
    if (cmd.allow !== undefined) DOWNLOADS.allow = !!cmd.allow;
    if (cmd.dir !== undefined) DOWNLOADS.dir = cmd.dir ? String(cmd.dir).replace(/^[\\/]+|[\\/]+$/g, "") : null;
    persistState();
    const items = [];
    if (chrome.downloads) {
      const found = await chrome.downloads.search({
        limit: Number(cmd.limit || 25),
        orderBy: ["-startTime"],
      });
      for (const item of found || []) {
        trackDownload(item);
        items.push(DOWNLOADS.items.get(item.id));
      }
    } else {
      items.push(...Array.from(DOWNLOADS.items.values()));
    }
    const latest = items.find((i) => i && i.path) || null;
    return {
      tabId: tab.id,
      configured: configure,
      allow: DOWNLOADS.allow,
      dir: DOWNLOADS.dir,
      dir_scope: DOWNLOADS.dir ? "subfolder of Chrome's default download directory" : null,
      dir_enforced: !!DOWNLOADS.dir,
      defaultDir: latest ? dirName(latest.path) : null,
      count: items.length,
      items,
      note: chrome.downloads
        ? "absolute folders are Chrome's to choose; dir routes into a subfolder; allow:false cancels new downloads"
        : "chrome.downloads unavailable - grant the 'downloads' permission to list downloads",
    };
  },

  // Answer a dialog that was left open with dialog:"wait".
  async dialog(cmd) {
    const tab = await targetTab(cmd.tabId);
    const accept = cmd.accept !== undefined ? !!cmd.accept : String(cmd.action || "accept").toLowerCase() !== "dismiss";
    const record = pendingDialogs.get(tab.id);
    await send(tab.id, "Page.handleJavaScriptDialog", {
      accept,
      promptText: accept ? String(cmd.promptText || "") : undefined,
    });
    if (record) record.handled = accept ? "accepted" : "dismissed";
    pendingDialogs.delete(tab.id);
    return { tabId: tab.id, handled: accept ? "accepted" : "dismissed", message: record ? record.message : null };
  },

  async dialogs(cmd) {
    const tab = cmd && cmd.tabId !== undefined ? await targetTab(cmd.tabId) : null;
    return {
      tabId: tab ? tab.id : null,
      open: Array.from(pendingDialogs.values()),
      log: dialogLog.slice(-20),
    };
  },

  // "Click, then give me the XHR": wait for a response whose URL matches, and
  // optionally hand back the body (parsed when it is JSON).
  async network(cmd) {
    const tab = await targetTab(cmd.tabId);
    if (cmd.list) {
      const st = await enableNetwork(tab.id);
      const limit = Number(cmd.limit || 50);
      const items = st.order
        .map((id) => st.requests.get(id))
        .filter(Boolean)
        .slice(-limit)
        .map((r) => ({
          method: r.method,
          url: r.url,
          status: r.status,
          type: r.type,
          mimeType: r.mimeType,
          requestId: r.requestId,
          ms: r.ts ? Date.now() - r.ts : null,
          hasPostData: !!r.hasPostData,
          ...(cmd.includeRequest
            ? {
                postData: r.postData,
                postTruncated: !!r.postTruncated,
                requestHeaders: r.requestHeaders,
              }
            : {}),
        }));
      return { tabId: tab.id, count: items.length, requests: items, inflight: st.inflight.size };
    }
    if (!cmd.urlPattern) throw new Error("network needs urlPattern, or list:true");
    const timeout = Number(cmd.timeout || 15000);
    const hit = await waitForMatchingResponse(tab.id, cmd.urlPattern, timeout);
    const out = {
      tabId: tab.id,
      url: hit.url,
      status: hit.status,
      mimeType: hit.mimeType,
      requestId: hit.requestId,
      method: hit.method,
      type: hit.type,
      hasPostData: !!hit.hasPostData,
    };
    if (cmd.includeRequest) {
      out.request = {
        method: hit.method,
        postData: hit.postData,
        postTruncated: !!hit.postTruncated,
        headers: hit.requestHeaders,
      };
    }
    if (cmd.includeBody) {
      const body = await responseBody(tab.id, hit.requestId);
      const max = Number(cmd.maxLength || 200000);
      out.body = body.slice(0, max);
      out.bodyTruncated = body.length > max;
      if (/json/i.test(hit.mimeType || "")) {
        try {
          out.json = JSON.parse(body);
        } catch {
          out.jsonError = "response body is not valid JSON";
        }
      }
    }
    return out;
  },

  // Cookies via chrome.cookies (needs the "cookies" permission); values are only
  // readable for cookie scopes your host permissions already cover.
  async cookies(cmd) {
    if (!chrome.cookies) {
      throw new Error("chrome.cookies unavailable - the extension needs the 'cookies' permission");
    }
    const action = String(cmd.action || "get").toLowerCase();
    const shape = (c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expirationDate || null,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
      hostOnly: c.hostOnly,
      session: c.session,
    });
    if (action === "get") {
      const query = {};
      if (cmd.url) query.url = String(cmd.url);
      if (cmd.domain) query.domain = String(cmd.domain);
      if (cmd.name) query.name = String(cmd.name);
      if (!query.url && !query.domain) {
        const tab = await targetTab(cmd.tabId);
        if (!/^https?:/i.test(tab.url || "")) throw new Error("pass url or domain: the active tab has no http(s) URL");
        query.url = tab.url;
      }
      const list = await chrome.cookies.getAll(query);
      return { action, query, count: list.length, cookies: list.map(shape) };
    }
    if (action === "set") {
      if (!cmd.name) throw new Error("cookies set needs name");
      const url = cmd.url
        ? String(cmd.url)
        : `https://${String(cmd.domain || "").replace(/^\./, "")}${String(cmd.path || "/")}`;
      if (url === "https://") throw new Error("cookies set needs url or domain");
      const details = { url, name: String(cmd.name), value: String(cmd.value ?? "") };
      if (cmd.domain) details.domain = String(cmd.domain);
      if (cmd.path) details.path = String(cmd.path);
      if (cmd.expires !== undefined) details.expirationDate = Number(cmd.expires);
      if (cmd.httpOnly !== undefined) details.httpOnly = !!cmd.httpOnly;
      if (cmd.secure !== undefined) details.secure = !!cmd.secure;
      if (cmd.sameSite) details.sameSite = String(cmd.sameSite);
      const cookie = await chrome.cookies.set(details);
      if (!cookie) throw new Error("cookie rejected by Chrome (url/domain/secure mismatch?)");
      return { action, cookie: shape(cookie) };
    }
    if (action === "clear") {
      const query = {};
      if (cmd.url) query.url = String(cmd.url);
      if (cmd.domain) query.domain = String(cmd.domain);
      if (cmd.name) query.name = String(cmd.name);
      if (!query.url && !query.domain) throw new Error("cookies clear needs url or domain (refusing to wipe every cookie)");
      const list = await chrome.cookies.getAll(query);
      const removed = [];
      for (const c of list) {
        const scheme = c.secure ? "https" : "http";
        const host = String(c.domain).replace(/^\./, "");
        const url = `${scheme}://${host}${c.path || "/"}`;
        try {
          await chrome.cookies.remove({ url, name: c.name });
          removed.push({ name: c.name, domain: c.domain, path: c.path });
        } catch {
          /* race: already gone */
        }
      }
      return { action, removed: removed.length, cookies: removed };
    }
    throw new Error(`unknown cookies action: ${action} (get|set|clear)`);
  },

  // localStorage / sessionStorage of the target tab's document.
  async storage(cmd) {
    const tab = await targetTab(cmd.tabId);
    const area = String(cmd.area || "local").toLowerCase();
    if (area !== "local" && area !== "session") throw new Error("storage area must be local or session");
    const action = String(cmd.action || "get").toLowerCase();
    if (!["get", "set", "clear"].includes(action)) throw new Error(`unknown storage action: ${action} (get|set|clear)`);
    const ctx = await frameContextFor(tab.id, cmd);
    const expr = inPage(`
      const store = window[${JSON.stringify(area)} + "Storage"];
      if (!store) throw new Error("no " + ${JSON.stringify(area)} + "Storage for this document");
      const action = ${JSON.stringify(action)};
      const items = ${JSON.stringify(cmd.items || {})};
      if (action === "set") {
        for (const key of Object.keys(items)) {
          const v = items[key];
          store.setItem(key, typeof v === "string" ? v : JSON.stringify(v));
        }
      } else if (action === "clear") {
        store.clear();
      }
      const out = {};
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        out[key] = store.getItem(key);
      }
      return out;`);
    const map = await evaluateIn(tab.id, expr, ctx);
    const entries = map && typeof map === "object" ? Object.keys(map) : [];
    const capped = {};
    for (const key of entries.slice(0, 100)) capped[key] = String(map[key]).slice(0, 2000);
    return { tabId: tab.id, area, action, count: entries.length, items: capped, frame: ctx.frameId || null };
  },

  // Device/UA/headers/geo/timezone/locale overrides, and reset:true to drop them
  // all. userAgent accepts clientHints (userAgentMetadata) so navigator.
  // userAgentData matches the claimed UA; viewport accepts screen dimensions and
  // orientation for mobile emulation.
  async emulate(cmd) {
    const tab = await targetTab(cmd.tabId);
    const applied = emulationApplied(tab.id);
    if (cmd.reset) {
      const cleared = await resetEmulation(tab.id);
      persistState();
      return { tabId: tab.id, reset: true, cleared, active: Array.from(applied) };
    }
    const done = [];
    if (cmd.viewport) {
      const v = cmd.viewport;
      const width = Number(v.width || 0);
      const height = Number(v.height || 0);
      if (!width || !height) throw new Error("viewport needs width and height");
      await send(tab.id, "Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: Number(v.deviceScaleFactor || 1),
        mobile: !!v.mobile,
        ...(v.screenWidth ? { screenWidth: Number(v.screenWidth) } : {}),
        ...(v.screenHeight ? { screenHeight: Number(v.screenHeight) } : {}),
      });
      applied.add("viewport");
      done.push("viewport");
      await send(tab.id, "Emulation.setTouchEmulationEnabled", { enabled: !!v.mobile, maxTouchPoints: v.mobile ? 5 : 1 });
      applied.add("touch");
      done.push("touch");
      if (v.orientation) {
        const o = v.orientation;
        const type = String((o && o.type) || "portraitPrimary");
        if (!/^(portrait|landscape)(Primary|Secondary)$/.test(type)) {
          throw new Error(`bad orientation type: ${type}`);
        }
        await send(tab.id, "Emulation.setScreenOrientationOverride", {
          angle: Number((o && o.angle) || (type.startsWith("landscape") ? 90 : 0)),
          type,
        });
        applied.add("orientation");
        done.push("orientation");
      }
    }
    if (cmd.userAgent) {
      const params = { userAgent: String(cmd.userAgent) };
      if (cmd.acceptLanguage) params.acceptLanguage = String(cmd.acceptLanguage);
      if (cmd.clientHints && typeof cmd.clientHints === "object") {
        // Chrome validates the metadata shape; keep only recognized fields.
        const h = cmd.clientHints;
        const meta = {
          ...(h.platform !== undefined ? { platform: String(h.platform) } : {}),
          ...(h.platformVersion !== undefined ? { platformVersion: String(h.platformVersion) } : {}),
          ...(h.architecture !== undefined ? { architecture: String(h.architecture) } : {}),
          ...(h.model !== undefined ? { model: String(h.model) } : {}),
          ...(h.mobile !== undefined ? { mobile: !!h.mobile } : {}),
          ...(h.bitness !== undefined ? { bitness: String(h.bitness) } : {}),
          ...(h.fullVersionList !== undefined ? { fullVersionList: h.fullVersionList } : {}),
          ...(h.wow64 !== undefined ? { wow64: !!h.wow64 } : {}),
        };
        params.userAgentMetadata = meta;
      }
      await send(tab.id, "Network.setUserAgentOverride", params);
      applied.add("ua");
      done.push("ua");
    }
    if (cmd.headers) {
      await send(tab.id, "Network.setExtraHTTPHeaders", { headers: cmd.headers });
      applied.add("headers");
      done.push("headers");
    }
    if (cmd.geo) {
      await send(tab.id, "Emulation.setGeolocationOverride", {
        latitude: Number(cmd.geo.latitude),
        longitude: Number(cmd.geo.longitude),
        accuracy: Number(cmd.geo.accuracy || 100),
      });
      applied.add("geo");
      done.push("geo");
    }
    if (cmd.timezone) {
      await send(tab.id, "Emulation.setTimezoneOverride", { timezoneId: String(cmd.timezone) });
      applied.add("timezone");
      done.push("timezone");
    }
    if (cmd.locale) {
      await send(tab.id, "Emulation.setLocaleOverride", { locale: String(cmd.locale) });
      applied.add("locale");
      done.push("locale");
    }
    if (!done.length) throw new Error("emulate needs viewport/userAgent/headers/geo/timezone/locale, or reset:true");
    persistState();
    return { tabId: tab.id, applied: done, active: Array.from(applied) };
  },

  // Accessibility tree with stable refs, e.g. '@e3 button "Submit"'.
  async snapshot(cmd) {
    const tab = await targetTab(cmd.tabId);
    const { nodes } = await send(tab.id, "Accessibility.getFullAXTree");
    const limit = Number(cmd.limit || 200);
    const map = new Map();
    const lines = [];
    let n = 0;
    for (const node of nodes || []) {
      if (node.ignored) continue;
      const role = node.role && node.role.value;
      if (!role || !AX_ROLES.has(String(role))) continue;
      const backendNodeId = node.backendDOMNodeId;
      if (!backendNodeId) continue;
      if (n >= limit) break;
      n += 1;
      const ref = `@e${n}`;
      map.set(ref, backendNodeId);
      const name = node.name && node.name.value ? String(node.name.value).replace(/\s+/g, " ").trim() : "";
      let line = `${ref} ${role}`;
      if (name) line += ` "${name.slice(0, 120)}"`;
      const value = node.value && node.value.value;
      if (value !== undefined && value !== null && value !== "") line += ` value="${String(value).slice(0, 60)}"`;
      if (node.disabled && node.disabled.value) line += " [disabled]";
      lines.push(line);
    }
    refs.set(tab.id, map);
    const text = lines.join("\n");
    const maxChars = Number(cmd.maxChars || 8000);
    return {
      tabId: tab.id,
      count: lines.length,
      truncated: text.length > maxChars,
      snapshot: text.slice(0, maxChars),
    };
  },

  async detach(cmd) {
    const tab = await targetTab(cmd.tabId);
    try {
      await chrome.debugger.detach({ tabId: tab.id });
    } catch {
      /* not attached */
    }
    clearTabState(tab.id);
    return { tabId: tab.id, detached: true };
  },

  async scroll(cmd) {
    const tab = await targetTab(cmd.tabId);
    const direction = String(cmd.direction || "down").toLowerCase();
    const ticks = Math.max(1, Number(cmd.amount || cmd.ticks || 3));
    const step = Number(cmd.delta || 120) * ticks;
    let deltaX = 0;
    let deltaY = 0;
    if (direction === "down") deltaY = step;
    else if (direction === "up") deltaY = -step;
    else if (direction === "left") deltaX = -step;
    else if (direction === "right") deltaX = step;
    else throw new Error("scroll direction must be up|down|left|right");
    const activated = await ensureForeground(tab, cmd);
    let point;
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      point = await refPoint(tab.id, objectId);
    } else if (cmd.selector || cmd.by) {
      const ctx = await frameContextFor(tab.id, cmd);
      const selector = await resolveTarget(tab.id, cmd, ctx);
      point = await elementPoint(tab.id, ctx, selector);
    } else {
      const { cssLayoutViewport } = await send(tab.id, "Page.getLayoutMetrics");
      point = {
        x: Math.round((cssLayoutViewport && cssLayoutViewport.clientWidth) || 400) / 2,
        y: Math.round((cssLayoutViewport && cssLayoutViewport.clientHeight) || 600) / 2,
      };
    }
    await send(tab.id, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      modifiers: modifierMask(cmd.modifiers),
      pointerType: "mouse",
    });
    let title = null;
    try {
      title = await evaluate(tab.id, "document.title", { timeout: 2000 });
    } catch {
      /* mid-scroll */
    }
    return { tabId: tab.id, scrolled: true, direction, deltaX, deltaY, point, title, activated };
  },

  async select(cmd) {
    const tab = await targetTab(cmd.tabId);
    const value = cmd.value !== undefined ? String(cmd.value) : cmd.text !== undefined ? String(cmd.text) : null;
    if (value === null) throw new Error("select needs value or text");
    const label = cmd.label !== undefined ? String(cmd.label) : null;
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      const out = await callOnRef(
        tab.id,
        objectId,
        "function (value, label) { if (!(this instanceof HTMLSelectElement)) throw new Error('not a select'); if (label) { const opt = Array.prototype.find.call(this.options, function (o) { return String(o.textContent || '').trim() === label; }); if (!opt) throw new Error('no option ' + label); this.value = opt.value; } else { this.value = value; if (this.value !== value && !label) throw new Error('no option ' + value); } this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return this.value; }",
        [value, label],
        "select",
      );
      return { tabId: tab.id, value: out, ref: String(cmd.ref) };
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = await resolveTarget(tab.id, cmd, ctx);
    const sel = JSON.stringify(selector);
    const expr = inPage(`
      const el = document.querySelector(${sel});
      if (!el) throw new Error("no element matches " + ${sel});
      if (!(el instanceof HTMLSelectElement)) throw new Error("element is not a select");
      const want = ${JSON.stringify(value)};
      const label = ${label ? JSON.stringify(label) : "null"};
      if (label) {
        const opt = Array.prototype.find.call(el.options, (o) => String(o.textContent || "").trim() === label);
        if (!opt) throw new Error("no option " + label);
        el.value = opt.value;
      } else {
        el.value = want;
        if (el.value !== want) throw new Error("no option " + want);
      }
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value;`);
    return { tabId: tab.id, value: await evaluateIn(tab.id, expr, ctx), selector, frame: ctx.frameId || null };
  },

  async check(cmd) {
    const tab = await targetTab(cmd.tabId);
    const checked = cmd.checked !== undefined ? !!cmd.checked : true;
    if (cmd.ref) {
      const { objectId } = await refObject(tab.id, cmd.ref);
      const out = await callOnRef(
        tab.id,
        objectId,
        "function (want) { const ty = String(this.type || '').toLowerCase(); if (ty !== 'checkbox' && ty !== 'radio') throw new Error('not a checkbox/radio'); this.checked = !!want; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); return this.checked; }",
        [checked],
        "check",
      );
      return { tabId: tab.id, checked: out, ref: String(cmd.ref) };
    }
    const ctx = await frameContextFor(tab.id, cmd);
    const selector = await resolveTarget(tab.id, cmd, ctx);
    const point = await elementPoint(tab.id, ctx, selector).catch(() => null);
    const activated = await ensureForeground(tab, cmd);
    if (point) await mouseClick(tab.id, point, { clicks: 1 });
    else {
      const sel = JSON.stringify(selector);
      const expr = inPage(`
        const el = document.querySelector(${sel});
        if (!el) throw new Error("no element matches " + ${sel});
        el.checked = ${checked ? "true" : "false"};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return el.checked;`);
      const value = await evaluateIn(tab.id, expr, ctx);
      return { tabId: tab.id, checked: value, selector, via: "dom", frame: ctx.frameId || null, activated };
    }
    const sel = JSON.stringify(selector);
    const read = inPage(`const el = document.querySelector(${sel}); return el ? el.checked : null;`);
    const value = await evaluateIn(tab.id, read, ctx);
    return { tabId: tab.id, checked: value, selector, via: "click", frame: ctx.frameId || null, activated };
  },

  async back(cmd) {
    const tab = await targetTab(cmd.tabId);
    const { currentIndex, entries } = await send(tab.id, "Page.getNavigationHistory");
    if (!entries || currentIndex <= 0) throw new Error("no back history");
    const entry = entries[currentIndex - 1];
    await send(tab.id, "Page.navigateToHistoryEntry", { entryId: entry.id });
    if (cmd.wait !== false) await waitForLoad(tab.id, Number(cmd.timeout || 15000));
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: tab.id, url: fresh.url, entryId: entry.id };
  },

  async forward(cmd) {
    const tab = await targetTab(cmd.tabId);
    const { currentIndex, entries } = await send(tab.id, "Page.getNavigationHistory");
    if (!entries || currentIndex >= entries.length - 1) throw new Error("no forward history");
    const entry = entries[currentIndex + 1];
    await send(tab.id, "Page.navigateToHistoryEntry", { entryId: entry.id });
    if (cmd.wait !== false) await waitForLoad(tab.id, Number(cmd.timeout || 15000));
    const fresh = await chrome.tabs.get(tab.id);
    return { tabId: tab.id, url: fresh.url, entryId: entry.id };
  },

  async frames(cmd) {
    const tab = await targetTab(cmd.tabId);
    const { frameTree } = await send(tab.id, "Page.getFrameTree");
    const list = flattenFrameTree(frameTree);
    return { tabId: tab.id, count: list.length, frames: list };
  },

  async console(cmd) {
    const tab = await targetTab(cmd.tabId);
    if (cmd.clear) consoleLog.set(tab.id, []);
    const limit = Number(cmd.limit || 50);
    const messages = (consoleLog.get(tab.id) || []).slice(-limit);
    return { tabId: tab.id, count: messages.length, messages };
  },

  async drag(cmd) {
    const tab = await targetTab(cmd.tabId);
    const activated = await ensureForeground(tab, cmd);
    const ctx = await frameContextFor(tab.id, cmd);
    const resolvePoint = async (which) => {
      if (cmd[`${which}Ref`]) {
        const { objectId } = await refObject(tab.id, cmd[`${which}Ref`]);
        return refPoint(tab.id, objectId);
      }
      const patch = { ...cmd };
      if (cmd[which]) patch.selector = String(cmd[which]);
      else if (cmd[`${which}Selector`]) patch.selector = cmd[`${which}Selector`];
      if (cmd[`${which}By`]) {
        patch.by = cmd[`${which}By`];
        patch.value = cmd[`${which}Value`];
      }
      const selector = await resolveTarget(tab.id, patch, ctx);
      return elementPoint(tab.id, ctx, selector);
    };
    if (cmd.x !== undefined && cmd.y !== undefined && cmd.toX !== undefined && cmd.toY !== undefined) {
      const from = { x: Math.round(Number(cmd.x)), y: Math.round(Number(cmd.y)) };
      const to = { x: Math.round(Number(cmd.toX)), y: Math.round(Number(cmd.toY)) };
      await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y, button: "none", buttons: 0, pointerType: "mouse" });
      await send(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, pointerType: "mouse" });
      await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: to.x, y: to.y, button: "left", buttons: 1, pointerType: "mouse" });
      await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, pointerType: "mouse" });
      return { tabId: tab.id, from, to, via: "coords", activated };
    }
    if (!cmd.from && !cmd.fromSelector && cmd.fromRef === undefined) {
      throw new Error("drag needs from+to selectors (or refs) or x/y/toX/toY");
    }
    const from = await resolvePoint("from");
    const to = await resolvePoint("to");
    await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y, button: "none", buttons: 0, pointerType: "mouse" });
    await send(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, pointerType: "mouse" });
    await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: to.x, y: to.y, button: "left", buttons: 1, pointerType: "mouse" });
    await send(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, pointerType: "mouse" });
    return { tabId: tab.id, from, to, via: "selectors", activated };
  },

  async windows(cmd) {
    const list = await chrome.windows.getAll({ populate: !!cmd.tabs, windowTypes: ["normal", "popup", "devtools"] });
    return list.map((w) => ({
      id: w.id,
      focused: w.focused,
      state: w.state,
      type: w.type,
      tabs: cmd.tabs
        ? (w.tabs || []).map((t) => ({ id: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId }))
        : undefined,
    }));
  },

  async waitUrl(cmd) {
    const tab = await targetTab(cmd.tabId);
    if (!cmd.urlPattern && !cmd.url) throw new Error("waitUrl needs urlPattern regex or url substring");
    const timeout = Number(cmd.timeout || 15000);
    const deadline = Date.now() + timeout;
    let re = null;
    if (cmd.urlPattern) {
      try {
        re = new RegExp(String(cmd.urlPattern));
      } catch (err) {
        throw new Error(`bad urlPattern regex: ${String((err && err.message) || err)}`);
      }
    }
    const want = cmd.url ? String(cmd.url) : null;
    for (;;) {
      const fresh = await chrome.tabs.get(tab.id);
      const url = fresh.url || "";
      const ok = re ? re.test(url) : url.includes(want);
      if (ok) return { tabId: tab.id, url, matched: true };
      if (Date.now() > deadline) throw new Error(`url did not match within ${timeout}ms (last: ${url})`);
      await sleep(150);
    }
  },

  async pdf(cmd) {
    const tab = await targetTab(cmd.tabId);
    const params = {
      printBackground: cmd.printBackground !== false,
      preferCSSPageSize: !!cmd.preferCSSPageSize,
      landscape: !!cmd.landscape,
      scale: cmd.scale !== undefined ? Number(cmd.scale) : 1,
    };
    const reply = await send(tab.id, "Page.printToPDF", params);
    const dataUrl = `data:application/pdf;base64,${reply.data}`;
    return { tabId: tab.id, url: tab.url, bytes: reply.data ? Math.floor((reply.data.length * 3) / 4) : 0, dataUrl };
  },

  // Fetch-domain interception: observe requests (with bodies), rewrite headers
  // or post data on the way out, stub responses, or hold requests for manual
  // release. Auth challenges are recorded and answered with Chrome's own prompt
  // - credentials never pass through the bridge.
  async intercept(cmd) {
    const tab = await targetTab(cmd.tabId);
    const action = String(cmd.action || "list").toLowerCase();
    const st = fetchSt(tab.id);
    if (action === "enable") {
      const patterns = Array.isArray(cmd.patterns) && cmd.patterns.length
        ? cmd.patterns.map((p) =>
            typeof p === "string" ? { urlPattern: p, requestStage: "Request" } : { urlPattern: String(p.urlPattern || "*"), requestStage: p.requestStage === "Response" ? "Response" : "Request" },
          )
        : [{ urlPattern: "*", requestStage: "Request" }];
      st.patterns = patterns;
      st.hold = !!cmd.hold;
      st.handleAuth = !!cmd.handleAuth;
      st.stubs = Array.isArray(cmd.stubs) ? cmd.stubs : [];
      await send(tab.id, "Fetch.enable", {
        patterns,
        handleAuthRequests: st.handleAuth,
      });
      st.enabled = true;
      persistState();
      return {
        tabId: tab.id,
        enabled: true,
        patterns,
        hold: st.hold,
        handleAuth: st.handleAuth,
        stubs: st.stubs.length,
      };
    }
    if (action === "disable") {
      try {
        await send(tab.id, "Fetch.disable", {});
      } catch {
        /* not enabled */
      }
      // Release anything still held so the page is never wedged.
      for (const rec of st.paused.values()) {
        if (rec.handled === "held") {
          try {
            await send(tab.id, "Fetch.continueRequest", { requestId: rec.requestId });
            rec.handled = "continued(disable)";
          } catch {
            /* expired */
          }
        }
      }
      st.enabled = false;
      st.stubs = [];
      persistState();
      return { tabId: tab.id, enabled: false };
    }
    if (action === "list") {
      return {
        tabId: tab.id,
        enabled: st.enabled,
        patterns: st.patterns,
        hold: st.hold,
        handleAuth: st.handleAuth,
        stubs: st.stubs,
        count: st.order.length,
        requests: st.order.map((id) => st.paused.get(id)).filter(Boolean),
        authChallenges: st.auth.slice(-20),
      };
    }
    if (["continue", "fulfill", "fail", "auth"].includes(action)) {
      const requestId = String(cmd.requestId || "");
      if (!requestId) throw new Error(`intercept ${action} needs requestId`);
      if (action === "continue") {
        const params = { requestId };
        if (cmd.url) params.url = String(cmd.url);
        if (cmd.method) params.method = String(cmd.method);
        if (cmd.postData !== undefined) params.postData = String(cmd.postData);
        if (cmd.headers) {
          params.headers = Object.entries(cmd.headers).map(([name, value]) => ({ name, value: String(value) }));
        }
        await send(tab.id, "Fetch.continueRequest", params);
      } else if (action === "fulfill") {
        await send(tab.id, "Fetch.fulfillRequest", {
          requestId,
          responseCode: Number(cmd.responseCode || 200),
          responseHeaders: Object.entries(cmd.headers || { "content-type": "application/json" }).map(
            ([name, value]) => ({ name, value: String(value) }),
          ),
          body: btoa(unescape(encodeURIComponent(String(cmd.body ?? "")))),
        });
      } else if (action === "fail") {
        await send(tab.id, "Fetch.failRequest", {
          requestId,
          errorReason: String(cmd.errorReason || "Failed"),
        });
      } else {
        const response = String(cmd.response || "default").toLowerCase();
        await send(tab.id, "Fetch.continueWithAuth", {
          requestId,
          authChallengeResponse: {
            response: response === "cancel" ? "CancelAuth" : "Default",
          },
        });
      }
      const rec = st.paused.get(requestId);
      if (rec) rec.handled = `${action}(manual)`;
      return { tabId: tab.id, requestId, handled: action };
    }
    throw new Error(`unknown intercept action: ${action} (enable|disable|list|continue|fulfill|fail|auth)`);
  },

  // Performance: metrics snapshot, heap usage, and CPU profiling start/stop.
  async perf(cmd) {
    const tab = await targetTab(cmd.tabId);
    const action = String(cmd.action || "metrics").toLowerCase();
    const st = perfState.get(tab.id) || { profiling: false, started: 0 };
    perfState.set(tab.id, st);
    if (action === "metrics") {
      await send(tab.id, "Performance.enable", {});
      const { metrics } = await send(tab.id, "Performance.getMetrics", {});
      const out = {};
      for (const m of metrics || []) out[m.name] = m.value;
      let heap = null;
      try {
        heap = await send(tab.id, "Runtime.getHeapUsage", {});
      } catch {
        /* heap usage needs Runtime.enable */
      }
      return {
        tabId: tab.id,
        metrics: out,
        heap: heap ? { usedMB: +(heap.usedSize / 1048576).toFixed(2), totalMB: +(heap.totalSize / 1048576).toFixed(2) } : null,
      };
    }
    if (action === "start") {
      await send(tab.id, "Profiler.enable", {});
      if (cmd.samplingInterval) await send(tab.id, "Profiler.setSamplingInterval", { interval: Number(cmd.samplingInterval) });
      await send(tab.id, "Profiler.start", {});
      st.profiling = true;
      st.started = Date.now();
      return { tabId: tab.id, profiling: true };
    }
    if (action === "stop") {
      const { profile } = await send(tab.id, "Profiler.stop", {});
      st.profiling = false;
      if (!profile) return { tabId: tab.id, profile: null };
      // Self-time ranking from the raw samples; raw profile only on request.
      const counts = new Map();
      for (const id of profile.samples || []) counts.set(id, (counts.get(id) || 0) + 1);
      const byNode = new Map((profile.nodes || []).map((n) => [n.id, n]));
      const total = (profile.samples || []).length || 1;
      const avgDelta = (profile.endTime - profile.startTime) / total / 1000; // ms per sample
      const top = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id, n]) => {
          const node = byNode.get(id);
          const frame = (node && node.callFrame) || {};
          return {
            function: frame.functionName || "(anonymous)",
            url: frame.url || null,
            line: frame.lineNumber !== undefined ? frame.lineNumber + 1 : null,
            selfMs: Math.round(n * avgDelta),
          };
        });
      const out = {
        tabId: tab.id,
        nodes: (profile.nodes || []).length,
        samples: (profile.samples || []).length,
        durationMs: Math.round(profile.endTime - profile.startTime),
        top,
      };
      if (cmd.includeProfile) {
        const raw = JSON.stringify(profile);
        const max = Number(cmd.maxLength || 200000);
        out.profile = raw.slice(0, max);
        out.profileTruncated = raw.length > max;
      }
      return out;
    }
    if (action === "status") {
      return { tabId: tab.id, profiling: st.profiling, started: st.started || null };
    }
    throw new Error(`unknown perf action: ${action} (metrics|start|stop|status)`);
  },

  // Challenge detection only - automated defeat is out of scope by design.
  // With wait:true the op polls until the challenge clears (the user solves it
  // in their own browser) or the timeout expires.
  async guard(cmd) {
    const tab = await targetTab(cmd.tabId);
    const timeout = Number(cmd.timeout || 60000);
    const wait = !!cmd.wait;
    const expr = inPage(`
      const scan = () => {
        const hints = [];
        let kind = null;
        const body = document.body ? String(document.body.innerText || "").slice(0, 50000) : "";
        const frames = Array.from(document.querySelectorAll("iframe")).map((f) =>
          String((f.getAttribute("src") || "") + " " + (f.getAttribute("title") || "")).toLowerCase());
        const mark = (k, hint) => { if (!kind) kind = k; hints.push(hint); };
        if (frames.some((s) => s.includes("challenges.cloudflare.com") || s.includes("turnstile"))) mark("cloudflare-turnstile", "turnstile iframe");
        if (frames.some((s) => s.includes("recaptcha"))) mark("recaptcha", "recaptcha iframe");
        if (frames.some((s) => s.includes("hcaptcha"))) mark("hcaptcha", "hcaptcha iframe");
        if (/checking your browser|attention required|cloudflare ray id/i.test(body)) mark("cloudflare", "cloudflare interstitial text");
        if (/verify you are human|are you a robot|unusual traffic|press & hold|i'm not a robot/i.test(body)) mark("challenge", "challenge text");
        if (/enable javascript and cookies|please turn javascript on/i.test(body)) mark("js-wall", "javascript wall text");
        if (/captcha/i.test(body)) mark("captcha", "captcha text");
        return { challenge: hints.length > 0, kind, hints, url: location.href };
      };
      const first = scan();
      if (!${wait ? "true" : "false"} || !first.challenge) return first;
      const deadline = Date.now() + ${timeout};
      for (;;) {
        await new Promise((r) => setTimeout(r, 500));
        const now = scan();
        if (!now.challenge) return { ...now, cleared: true, waitedMs: ${timeout} - Math.max(0, deadline - Date.now()) };
        if (Date.now() > deadline) return { ...now, cleared: false, waitedMs: ${timeout} };
      }`);
    const result = await evaluateIn(tab.id, expr, null);
    return {
      tabId: tab.id,
      ...result,
      policy: "detection only - solve challenges manually in the browser; bypass is excluded by design",
    };
  },

  // Automation fingerprinting detection: report the signals a site can see.
  // Circumvention is excluded by design; this is an honest mirror only.
  async fingerprint(cmd) {
    const tab = await targetTab(cmd.tabId);
    const expr = inPage(`
      const docVars = Object.getOwnPropertyNames(document).filter((n) => /cdc_|\\$[a-z]{2,}_.{8,}/i.test(n));
      const winVars = Object.getOwnPropertyNames(window).filter((n) => /cdc_|selenium|webdriver|playwright|puppeteer|nightmare/i.test(n));
      const out = {
        webdriver: navigator.webdriver === true,
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        languages: Array.from(navigator.languages || []),
        hardwareConcurrency: navigator.hardwareConcurrency || null,
        deviceMemory: navigator.deviceMemory || null,
        plugins: navigator.plugins ? navigator.plugins.length : null,
        chromeObject: typeof window.chrome !== "undefined",
        chromeRuntime: !!(window.chrome && window.chrome.runtime && window.chrome.runtime.id),
        automationFlags: { documentVars: docVars, windowVars: winVars },
        userAgentData: navigator.userAgentData ? {
          platform: navigator.userAgentData.platform,
          mobile: navigator.userAgentData.mobile,
          brands: (navigator.userAgentData.brands || []).map((b) => b.brand + "/" + b.version),
        } : null,
      };
      out.automationLikely = out.webdriver || docVars.length > 0 || winVars.length > 0;
      return out;`);
    return {
      tabId: tab.id,
      ...(await evaluateIn(tab.id, expr, null)),
      policy: "detection only - fingerprint evasion is excluded by design",
    };
  },

  // Debugger session management: list attachments (with idle ages) and detach
  // individually or wholesale, so nothing leaks until tab closure.
  async debugger(cmd) {
    const action = String((cmd && cmd.action) || "list").toLowerCase();
    if (action === "log") {
      return { pumpLog: pumpLog.slice(-30), workers: Array.from(workers), generation: loopGeneration };
    }
    if (action === "list") {
      const now = Date.now();
      return {
        attached: Array.from(attached).map((tabId) => ({
          tabId,
          idleMs: now - (lastUsed.get(tabId) || now),
          domainsReady: domainsReady.has(tabId),
          network: (networkState.get(tabId) || {}).enabled || false,
          fetch: (fetchState.get(tabId) || {}).enabled || false,
          profiling: (perfState.get(tabId) || {}).profiling || false,
          emulation: Array.from(emulationState.get(tabId) || []),
          pendingDialog: pendingDialogs.has(tabId),
        })),
        idleDetachMs: IDLE_DETACH_MS,
      };
    }
    if (action === "detachAll") {
      const detached = [];
      for (const tabId of Array.from(attached)) {
        try {
          await chrome.debugger.detach({ tabId });
        } catch {
          /* already gone */
        }
        clearTabState(tabId);
        detached.push(tabId);
      }
      return { detached };
    }
    const tab = await targetTab(cmd.tabId);
    try {
      await chrome.debugger.detach({ tabId: tab.id });
    } catch {
      /* not attached */
    }
    clearTabState(tab.id);
    return { tabId: tab.id, detached: true };
  },
};

// ---- command loop -----------------------------------------------------------

// Commands without an explicit tabId run in the shared "default" lane; their tab
// is resolved inside the op. Keep them reachable for dialog policy decisions.
const unassignedCmds = new Set();

function dialogCmdFor(tabId) {
  return activeCmds.get(tabId) || unassignedCmds.values().next().value || null;
}

// Diagnostics: the last pump events survive long enough to inspect after a
// stall, via {"op":"debugger","action":"log"}.
const pumpLog = [];
function note(entry) {
  pumpLog.push({ ts: Date.now(), ...entry });
  if (pumpLog.length > 40) pumpLog.shift();
}

async function postResult(cfg, payload) {
  try {
    await fetch(`${cfg.base}/result`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hic-token": cfg.token },
      body: JSON.stringify(payload),
    });
    return true;
  } catch (err) {
    note({ what: "result-post-failed", id: payload.id, err: String((err && err.message) || err) });
    // The bridge missed the answer (restart, network blip). Post it once more so
    // the caller is not left hanging until its own timeout.
    await sleep(500);
    try {
      await fetch(`${cfg.base}/result`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-hic-token": cfg.token },
        body: JSON.stringify(payload),
      });
      return true;
    } catch (err2) {
      note({ what: "result-post-retry-failed", id: payload.id, err: String((err2 && err2.message) || err2) });
      return false;
    }
  }
}

async function run(cmd, cfg) {
  const started = Date.now();
  const key = cmd.tabId !== undefined && cmd.tabId !== null ? cmd.tabId : null;
  if (key !== null) activeCmds.set(key, cmd);
  else unassignedCmds.add(cmd);
  note({ what: "run-start", id: cmd.id, op: cmd.op, tabId: key });
  let payload;
  try {
    const op = OPS[cmd.op];
    if (!op) throw new Error(`unknown op: ${cmd.op}`);
    const result = await op(cmd);
    payload = { id: cmd.id, ok: true, result, ms: Date.now() - started };
  } catch (err) {
    payload = { id: cmd.id, ok: false, error: String((err && err.message) || err), ms: Date.now() - started };
  } finally {
    if (key !== null) activeCmds.delete(key);
    else unassignedCmds.delete(cmd);
  }
  note({ what: "run-done", id: cmd.id, ok: payload.ok, ms: payload.ms });
  await postResult(cfg, payload);
}

async function pumpWorker(workerId) {
  const generation = loopGeneration; // workers share the current generation
  workers.add(workerId);
  let backoff = 1000 + workerId * 300;
  while (loopGeneration === generation) {
    const cfg = await config();
    if (!cfg.token) {
      await setBadge("key");
      await sleep(3000);
      continue;
    }
    let cmd = null;
    try {
      const resp = await fetch(`${cfg.base}/next?wait=25`, {
        headers: { "x-hic-token": cfg.token },
        cache: "no-store",
      });
      if (resp.status === 401) {
        await setBadge("key");
        await sleep(5000);
        continue;
      }
      if (resp.status === 204) {
        backoff = 1000;
        await setBadge("on");
        continue;
      }
      if (!resp.ok) throw new Error(`bridge answered ${resp.status}`);
      cmd = await resp.json();
      backoff = 1000;
      await setBadge("on");
    } catch (err) {
      note({ what: "poll-failed", workerId, err: String((err && err.message) || err) });
      await setBadge("off");
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 15000);
      continue;
    }
    // A command that was fetched must always be answered - never dropped.
    try {
      await run(cmd, cfg);
    } catch (err) {
      note({ what: "run-crashed", id: cmd.id, err: String((err && err.message) || err) });
      await postResult(cfg, {
        id: cmd.id,
        ok: false,
        error: `worker crashed: ${String((err && err.message) || err)}`,
        ms: 0,
      });
    }
  }
  workers.delete(workerId);
}

function ensurePump() {
  for (let i = 0; i < WORKER_COUNT; i += 1) {
    if (!workers.has(i)) pumpWorker(i);
  }
}

(async () => {
  const { restored } = await restoreState();
  if (restored) console.log(`hic: reconciled ${restored} debugger attachment(s) after worker restart`);
  ensurePump();
})();

chrome.alarms.create("hic-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => ensurePump());
chrome.runtime.onStartup.addListener(() => ensurePump());
chrome.runtime.onInstalled.addListener((details) => {
  ensurePump();
  if (details.reason === "install") chrome.runtime.openOptionsPage();
});
chrome.storage.onChanged.addListener((changes, area) => {
  // Our own state snapshots (session area) must not restart the workers - that
  // would churn them on every command and race in-flight ones.
  if (area === "session" && changes && PERSIST_KEY in changes) return;
  loopGeneration += 1;
  workers.clear();
  setTimeout(ensurePump, 0);
});
