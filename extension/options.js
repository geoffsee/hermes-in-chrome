const $ = (id) => document.getElementById(id);
const DEFAULT_BASE = "http://127.0.0.1:8787";

async function load() {
  const { hic = {} } = await chrome.storage.local.get("hic");
  $("base").value = hic.base || DEFAULT_BASE;
  $("token").value = hic.token || "";
}

async function save() {
  const base = ($("base").value || DEFAULT_BASE).trim().replace(/\/+$/, "");
  const token = $("token").value.trim();
  await chrome.storage.local.set({ hic: { base, token } });
  $("out").textContent = `saved -> ${base}${token ? ` (token ${token.length} chars)` : " (no token)"}`;
}

async function test() {
  const base = ($("base").value || DEFAULT_BASE).trim().replace(/\/+$/, "");
  const token = $("token").value.trim();
  $("out").textContent = "testing...";
  try {
    const resp = await fetch(`${base}/health`, { cache: "no-store" });
    const body = await resp.json();
    const authed = await fetch(`${base}/next?wait=0`, { headers: { "x-hic-token": token } });
    body.token_accepted = authed.status !== 401;
    $("out").textContent = JSON.stringify(body, null, 2);
  } catch (err) {
    $("out").textContent = `bridge unreachable at ${base}\n${String(err)}`;
  }
}

$("save").addEventListener("click", save);
$("test").addEventListener("click", test);
load();
