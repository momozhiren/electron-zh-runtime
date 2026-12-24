/* CDP injector: attaches the runtime translator to a running Electron app.
 *
 *   node inject.mjs                 keep translating (long running)
 *   node inject.mjs --dump          write the untranslated on-screen strings to logs/dom-strings.json
 *   node inject.mjs --verify        write what the page reports to logs/verify.json
 *   node inject.mjs --stop          stop the injector recorded in logs/injector.pid
 *
 * Port comes from --port or APP_ZH_PORT (default 9229). Dictionary and rules are read from
 * this folder: dict.json and rules.json, and are re-read whenever they change on disk.
 *
 * Optional:
 *   --expect <regex>   only attach to pages whose url or title matches (APP_ZH_EXPECT)
 *   --idle <n>         exit after n consecutive failed polls (APP_ZH_IDLE_LIMIT, default 15)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/* Global WebSocket is stable from Node 22. Fail loudly instead of throwing
 * ReferenceError deep inside the first attach. */
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);
if (NODE_MAJOR < 22) {
  console.error(`inject.mjs needs Node 22 or newer (global WebSocket); this is ${process.versions.node}`);
  process.exit(1);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.APP_ZH_HOME || HERE;
const TRANSLATOR = path.join(HERE, "translator.js");
const DICT_FILE = path.join(DIR, "dict.json");
const RULES_FILE = path.join(DIR, "rules.json");
const LOG_DIR = path.join(DIR, "logs");
const LOG = path.join(LOG_DIR, "inject.log");
const PID_FILE = path.join(LOG_DIR, "injector.pid");

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : undefined;
};

const PORT = Number(opt("--port") || process.env.APP_ZH_PORT || 9229);
const DUMP = flag("--dump");
const VERIFY = flag("--verify");
const STOP = flag("--stop");
const EXPECT = opt("--expect") || process.env.APP_ZH_EXPECT || "";
const IDLE_LIMIT = Number(opt("--idle") || process.env.APP_ZH_IDLE_LIMIT || 15);

let expectRe = null;
if (EXPECT) {
  try {
    expectRe = new RegExp(EXPECT);
  } catch (e) {
    console.error(`bad --expect regex: ${e.message}`);
    process.exit(1);
  }
}

fs.mkdirSync(LOG_DIR, { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}\n`;
  try { fs.appendFileSync(LOG, line); } catch {}
  /* Run by hand, the console is the only way to tell whether it attached. */
  process.stdout.write(line);
}

/* ---------- pid file ---------- */

function readPid() {
  try {
    const n = Number(String(fs.readFileSync(PID_FILE, "utf8")).trim().split(/\r?\n/)[0]);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writePid() {
  try { fs.writeFileSync(PID_FILE, `${process.pid}\n`); } catch {}
}

function cleanupPid() {
  try {
    if (readPid() === process.pid) fs.unlinkSync(PID_FILE);
  } catch {}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stopInjector() {
  const pid = readPid();
  if (!pid) {
    log("stop: no pid file, nothing to do");
    return 0;
  }
  if (pid === process.pid) {
    log("stop: pid file points at this process, refusing");
    return 1;
  }
  try {
    process.kill(pid, 0);
  } catch {
    log(`stop: pid ${pid} is not running, removing stale pid file`);
    try { fs.unlinkSync(PID_FILE); } catch {}
    return 0;
  }
  try {
    process.kill(pid, "SIGTERM");
    log(`stop: sent SIGTERM to pid ${pid}`);
  } catch (e) {
    log(`stop: failed to signal pid ${pid}: ${e.message}`);
    return 1;
  }
  /* On Windows process.kill maps SIGTERM to TerminateProcess, so the target
   * never runs its own cleanup. Wait for it to go away and reclaim the pid
   * file here. */
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    try { process.kill(pid, 0); } catch { break; }
  }
  try { fs.unlinkSync(PID_FILE); } catch {}
  log(`stop: injector ${pid} stopped`);
  return 0;
}

/* ---------- dictionary pack (hot reloadable) ---------- */

const jsLiteral = (v) => JSON.stringify(v).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

let dict = {};
let rules = [];
let preload = "";
let packSig = "";

function fileSig(f) {
  try {
    const s = fs.statSync(f);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
}

function currentSig() {
  return [fileSig(DICT_FILE), fileSig(RULES_FILE), fileSig(TRANSLATOR)].join("|");
}

function loadPack() {
  const d = JSON.parse(fs.readFileSync(DICT_FILE, "utf8"));
  const r = JSON.parse(fs.readFileSync(RULES_FILE, "utf8"));
  /* A file that parses but has the wrong shape (null, an array) used to be
   * accepted and would silently wipe every translation on screen. */
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error('dict.json must be a JSON object of "English": "中文"');
  if (!Array.isArray(r)) throw new Error('rules.json must be a JSON array of ["regex", "template"]');
  const t = fs.readFileSync(TRANSLATOR, "utf8");
  const p =
    `window.__APP_ZH_DICT = ${jsLiteral(d)};\n` +
    `window.__APP_ZH_RULES = ${jsLiteral(r)};\n` +
    t;
  /* Assign only after every file parsed, so a half-written dict.json cannot
   * leave a mixed old/new pack in place. */
  dict = d;
  rules = r;
  preload = p;
  packSig = currentSig();
}

function packChanged() {
  return currentSig() !== packSig;
}

function reloadExpr() {
  return (
    `(() => { if (window.__appZh && typeof window.__appZh.reload === "function") ` +
    `{ return JSON.stringify(window.__appZh.reload(${jsLiteral(dict)}, ${jsLiteral(rules)})); } ` +
    `return "no-reload"; })()`
  );
}

/* ---------- CDP plumbing ---------- */

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`list ${res.status}`);
  return res.json();
}

function matchesExpect(t) {
  if (!expectRe) return true;
  try {
    return expectRe.test(t.url || "") || expectRe.test(t.title || "");
  } catch {
    return true;
  }
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pending = new Map();
    const api = {
      ws,
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const msgId = ++id;
          pending.set(msgId, { res, rej });
          try { ws.send(JSON.stringify({ id: msgId, method, params })); }
          catch (e) { pending.delete(msgId); rej(e); return; }
          setTimeout(() => {
            if (pending.has(msgId)) { pending.delete(msgId); rej(new Error(`timeout ${method}`)); }
          }, 10000);
        });
      },
    };
    ws.addEventListener("open", () => resolve(api));
    ws.addEventListener("error", () => reject(new Error("ws error")));
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      const p = msg.id && pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    });
  });
}

/* The engine owns the skip rules and the attribute list, so the dump asks it
 * (window.__appZh.audit) instead of keeping a second copy that drifts. The
 * fallback below only runs when the engine is not attached yet. */
const FALLBACK_SCAN = `(() => {
  const out = new Map();
  const add = (s) => {
    const t = String(s || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 400) return;
    if (!/[A-Za-z]{2}/.test(t)) return;
    if (/[\\u4e00-\\u9fff]/.test(t)) return;
    if (/[\\u3000-\\u303f\\uff00-\\uffef]/.test(t)) return;
    if (/^[-\\d\\s.,%:/+]+$/.test(t)) return;
    out.set(t, (out.get(t) || 0) + 1);
  };
  const skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, KBD: 1, SAMP: 1, SVG: 1, CANVAS: 1, TEXTAREA: 1 };
  const skipClass = ["cm-editor", "monaco-editor", "xterm", "prose", "markdown", "hljs", "shiki", "katex", "mermaid"];
  const skips = (el) => {
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (skipTags[e.tagName]) return true;
      if (e.isContentEditable) return true;
      if (e.hasAttribute && e.hasAttribute("data-zh-skip")) return true;
      const cn = e.getAttribute && e.getAttribute("class");
      if (cn && skipClass.some((c) => cn.indexOf(c) >= 0)) return true;
    }
    return false;
  };
  const attrs = ["placeholder", "title", "aria-label", "aria-description", "aria-placeholder", "alt"];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
  let n = w.nextNode();
  while (n) {
    if (n.nodeType === 3) {
      const p = n.parentElement;
      if (p && !skips(p)) add(n.nodeValue);
    } else if (n.nodeType === 1 && !skips(n)) {
      for (const a of attrs) {
        const v = n.getAttribute && n.getAttribute(a);
        if (v) add(v);
      }
    }
    n = w.nextNode();
  }
  return [...out.entries()].sort((a, b) => b[1] - a[1]);
})()`;

const DUMP_EXPR = `(() => {
  if (window.__appZh && typeof window.__appZh.audit === "function") {
    try { return JSON.stringify({ rows: window.__appZh.audit().remaining }); } catch (e) {}
  }
  return JSON.stringify({ rows: ${FALLBACK_SCAN} });
})()`;

async function dumpOnce() {
  const targets = await listTargets();
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && matchesExpect(t));
  const collected = new Map();
  for (const t of pages) {
    try {
      const api = await connect(t.webSocketDebuggerUrl);
      await api.send("Runtime.enable");
      const r = await api.send("Runtime.evaluate", { expression: DUMP_EXPR, returnByValue: true });
      const parsed = JSON.parse(r.result.value || "{}");
      for (const row of parsed.rows || []) {
        if (Array.isArray(row)) collected.set(row[0], (collected.get(row[0]) ?? 0) + row[1]);
        else collected.set(row, (collected.get(row) ?? 0) + 1);
      }
      api.ws.close();
    } catch (e) {
      log(`dump failed ${t.id}: ${e.message}`);
    }
  }
  const out = path.join(LOG_DIR, "dom-strings.json");
  fs.writeFileSync(out, JSON.stringify([...collected.entries()], null, 0));
  log(`dump: ${collected.size} strings -> ${out}`);
}

async function verifyOnce() {
  const targets = await listTargets();
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && matchesExpect(t));
  const results = [];
  for (const t of pages) {
    try {
      const api = await connect(t.webSocketDebuggerUrl);
      await api.send("Runtime.enable");
      const r = await api.send("Runtime.evaluate", {
        expression:
          'JSON.stringify({ok: !!window.__appZh, dict: window.__appZh && window.__appZh.size, rules: window.__appZh && window.__appZh.rules, stats: window.__appZh && window.__appZh.stats, url: location.href, sample: (document.body.innerText || "").slice(0, 400)})',
        returnByValue: true,
      });
      results.push({ url: t.url, ...JSON.parse(r.result.value || "{}") });
      api.ws.close();
    } catch (e) {
      results.push({ url: t.url, error: e.message });
    }
  }
  fs.writeFileSync(path.join(LOG_DIR, "verify.json"), JSON.stringify(results, null, 2));
  log(`verify: ${results.length} page(s)`);
  return results;
}

/* target id -> { ws, send, scriptId } once attached, null while connecting */
const attached = new Map();
/* A socket that neither opens nor errors would hold its target id forever and
 * the id would never be retried. Give up on the handshake and try again. */
const ATTACH_TIMEOUT_MS = Number(process.env.APP_ZH_ATTACH_TIMEOUT || 8000);

function attach(t) {
  attached.set(t.id, null);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const msgId = ++id;
      pending.set(msgId, { res, rej });
      try { ws.send(JSON.stringify({ id: msgId, method, params })); }
      catch (e) { pending.delete(msgId); rej(e); return; }
      setTimeout(() => {
        if (pending.has(msgId)) { pending.delete(msgId); rej(new Error(`timeout ${method}`)); }
      }, 10000);
    });
  const conn = { ws, send, scriptId: null, url: t.url };
  const guard = setTimeout(() => {
    if (attached.get(t.id) !== null) return;
    log(`attach timeout ${t.id} after ${ATTACH_TIMEOUT_MS}ms, will retry`);
    try { ws.close(); } catch {}
    attached.delete(t.id);
  }, ATTACH_TIMEOUT_MS);

  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch { return; }
    const p = msg.id && pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.rej(new Error(msg.error.message));
    else p.res(msg.result);
  });

  ws.addEventListener("open", async () => {
    clearTimeout(guard);
    try {
      await send("Page.enable");
      await send("Runtime.enable");
      const added = await send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
      conn.scriptId = added && added.identifier ? added.identifier : null;
      await send("Runtime.evaluate", { expression: preload, returnByValue: true });
      log(`attached ${t.id} ${t.url}`);
      attached.set(t.id, conn);
    } catch (e) {
      log(`attach failed ${t.id}: ${e.message}`);
      try { ws.close(); } catch {}
      attached.delete(t.id);
    }
  });

  ws.addEventListener("close", () => {
    clearTimeout(guard);
    if (attached.get(t.id) === conn || attached.get(t.id) === null) attached.delete(t.id);
    log(`detached ${t.id}`);
  });
  ws.addEventListener("error", () => {
    clearTimeout(guard);
    if (attached.get(t.id) === null) attached.delete(t.id);
  });
}

/* Push a freshly loaded pack into every attached page: swap the script that
 * runs on new documents, then reload the live one. */
async function reloadAll() {
  for (const [tid, conn] of attached) {
    if (!conn) continue;
    try {
      if (conn.scriptId) {
        try { await conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: conn.scriptId }); } catch {}
      }
      const added = await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
      conn.scriptId = added && added.identifier ? added.identifier : null;
      const res = await conn.send("Runtime.evaluate", { expression: reloadExpr(), returnByValue: true });
      log(`reloaded ${tid} -> ${res && res.result ? res.result.value : "?"}`);
    } catch (e) {
      log(`reload failed ${tid}: ${e.message}`);
    }
  }
}

async function loop() {
  writePid();
  process.on("exit", cleanupPid);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => { cleanupPid(); process.exit(0); });
  }
  log(
    `injector started (pid ${process.pid}, ${Object.keys(dict).length} entries, ${rules.length} rules, port ${PORT}` +
      `${EXPECT ? `, expect ${EXPECT}` : ""})`
  );
  let lastSig = "";
  let idle = 0;
  while (true) {
    try {
      const targets = await listTargets();
      const all = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
      const pages = all.filter(matchesExpect);
      if (expectRe && all.length && !pages.length) {
        log(`WARN: ${all.length} page(s) on port ${PORT} but none match --expect ${EXPECT}; not attaching`);
      }
      idle = 0;
      const sig = pages.map((p) => p.id).join(",");
      if (sig !== lastSig) { log(`pages: ${pages.map((p) => p.url).join(" | ") || "-"}`); lastSig = sig; }
      for (const p of pages) if (!attached.has(p.id)) attach(p);

      if (packChanged()) {
        try {
          loadPack();
          log(`pack changed -> ${Object.keys(dict).length} entries, ${rules.length} rules`);
          await reloadAll();
        } catch (e) {
          /* Most likely a half-written file. Keep the previous pack and mark the
           * current on-disk state as seen, so we retry on the next change. */
          log(`pack reload failed, keeping previous pack: ${e.message}`);
          packSig = currentSig();
        }
      }
    } catch {
      idle++;
      if (idle >= IDLE_LIMIT) {
        log(`app unreachable for ${idle} polls, exiting`);
        cleanupPid();
        process.exit(0);
      }
    }
    await sleep(2000);
  }
}

if (STOP) {
  stopInjector().then((code) => process.exit(code)).catch((e) => { log(`stop error: ${e.message}`); process.exit(1); });
} else if (VERIFY) {
  verifyOnce().then(() => process.exit(0)).catch((e) => { log(`verify error: ${e.message}`); process.exit(1); });
} else if (DUMP) {
  dumpOnce().then(() => process.exit(0)).catch((e) => { log(`dump error: ${e.message}`); process.exit(1); });
} else {
  try {
    loadPack();
  } catch (e) {
    console.error(`cannot load dictionary pack: ${e.message}`);
    process.exit(1);
  }
  loop();
}
