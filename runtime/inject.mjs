/* CDP injector: attaches the runtime translator to a running Electron app.
 *
 *   node inject.mjs                 keep translating (long running)
 *   node inject.mjs --dump          write the untranslated on-screen strings to logs/dom-strings.json
 *   node inject.mjs --verify        write what the page reports to logs/verify.json (exit 1 when nothing is translated)
 *   node inject.mjs --stop          ask the injector recorded in logs/injector.pid to stop
 *   node inject.mjs --preset capy   use presets/capy for dictionary, rules, logs and the port
 *
 * Dictionary and rules are read from APP_ZH_HOME, or presets/<preset> with --preset,
 * or this folder, and are re-read whenever they change on disk.
 *
 * Optional:
 *   --port <n>         debug port; otherwise logs/active.json, then APP_ZH_PORT, then 9229
 *   --expect <regex>   only attach to pages whose url or title matches (APP_ZH_EXPECT)
 *   --idle <n>         exit after n consecutive failed polls (APP_ZH_IDLE_LIMIT, default 15)
 *   --force            with --stop: kill the pid directly instead of asking it to stop
 *   --sample           include a body text sample in verify.json (off by default)
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

/* Global WebSocket is stable from Node 22. Fail loudly instead of throwing
 * ReferenceError deep inside the first attach. */
const NODE_MAJOR = Number(process.versions.node.split(".")[0]);
if (NODE_MAJOR < 22) {
  console.error(`inject.mjs needs Node 22 or newer (global WebSocket); this is ${process.versions.node}`);
  process.exit(1);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const TRANSLATOR = process.env.APP_ZH_TRANSLATOR || path.join(HERE, "translator.js");

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n) => {
  const i = argv.indexOf(n);
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : undefined;
};

const PRESET = opt("--preset") || process.env.APP_ZH_PRESET || "";
const DIR = process.env.APP_ZH_HOME || (PRESET ? path.join(ROOT, "presets", PRESET) : HERE);
const DICT_FILE = path.join(DIR, "dict.json");
const RULES_FILE = path.join(DIR, "rules.json");
const LOG_DIR = path.join(DIR, "logs");
const LOG = path.join(LOG_DIR, "inject.log");
const PID_FILE = path.join(LOG_DIR, "injector.pid");
const ACTIVE_FILE = path.join(LOG_DIR, "active.json");
const STOP_FILE = path.join(LOG_DIR, "stop.request");

const DUMP = flag("--dump");
const VERIFY = flag("--verify");
const STOP = flag("--stop");
const FORCE = flag("--force");
const SAMPLE = flag("--sample");
const IDLE_LIMIT = Number(opt("--idle") || process.env.APP_ZH_IDLE_LIMIT || 15);

function readActive() {
  try { return JSON.parse(fs.readFileSync(ACTIVE_FILE, "utf8")); } catch { return null; }
}

const ACTIVE = readActive();
const PORT = Number(opt("--port") || (ACTIVE && ACTIVE.port) || process.env.APP_ZH_PORT || 9229);

function presetExpect() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(DIR, "preset.json"), "utf8"));
    return typeof cfg.expect === "string" ? cfg.expect : "";
  } catch {
    return "";
  }
}

const EXPECT = opt("--expect") || process.env.APP_ZH_EXPECT || presetExpect();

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

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/* Co-operative stop: drop a request next to the pid file and let the running
 * injector dispose the page engine itself. Never signal a pid straight from
 * here, because a stale pid file can point at an unrelated process. */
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
  if (!alive(pid)) {
    log(`stop: pid ${pid} is not running, removing stale pid file`);
    try { fs.unlinkSync(PID_FILE); } catch {}
    return 0;
  }
  if (FORCE) {
    try {
      process.kill(pid, "SIGTERM");
      log(`stop: forcibly signalled pid ${pid}`);
    } catch (e) {
      log(`stop: failed to signal pid ${pid}: ${e.message}`);
      return 1;
    }
  } else {
    try { fs.writeFileSync(STOP_FILE, `${pid}\n`); }
    catch (e) { log(`stop: cannot write ${STOP_FILE}: ${e.message}`); return 1; }
    log(`stop: asked pid ${pid} to stop`);
  }
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (!alive(pid)) {
      try { if (readPid() === pid) fs.unlinkSync(PID_FILE); } catch {}
      log(`stop: injector ${pid} stopped`);
      return 0;
    }
  }
  log(`stop: injector ${pid} did not stop within 10s (pid file kept)`);
  return 1;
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

function validatePack(d, r) {
  if (!d || typeof d !== "object" || Array.isArray(d)) throw new Error('dict.json must be a JSON object of "English": "中文"');
  for (const k of Object.keys(d)) {
    if (typeof d[k] !== "string" || !d[k]) throw new Error(`dict.json["${k}"] must be a non-empty string`);
  }
  if (!Array.isArray(r)) throw new Error('rules.json must be a JSON array of ["regex", "template"]');
  r.forEach((row, i) => {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || typeof row[1] !== "string") {
      throw new Error(`rules.json[${i}] must be ["regex", "template"]`);
    }
    try { new RegExp(row[0]); } catch (e) { throw new Error(`rules.json[${i}] does not compile: ${e.message}`); }
  });
}

function loadPack() {
  const d = JSON.parse(fs.readFileSync(DICT_FILE, "utf8"));
  const r = JSON.parse(fs.readFileSync(RULES_FILE, "utf8"));
  validatePack(d, r);
  const t = fs.readFileSync(TRANSLATOR, "utf8");
  /* Catch a syntax error here, while the previous pack is still usable. */
  try { new vm.Script(t, { filename: "translator.js" }); }
  catch (e) { throw new Error(`translator.js does not parse: ${e.message}`); }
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
          const timer = setTimeout(() => {
            if (pending.has(msgId)) { pending.delete(msgId); rej(new Error(`timeout ${method}`)); }
          }, 10000);
          pending.set(msgId, { res, rej, timer });
          try { ws.send(JSON.stringify({ id: msgId, method, params })); }
          catch (e) { clearTimeout(timer); pending.delete(msgId); rej(e); }
        });
      },
    };
    const guard = setTimeout(() => reject(new Error("connect timeout")), 8000);
    ws.addEventListener("open", () => { clearTimeout(guard); resolve(api); });
    ws.addEventListener("error", () => { clearTimeout(guard); reject(new Error("ws error")); });
    ws.addEventListener("message", (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      const p = msg.id && pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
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

const VERIFY_EXPR =
  'JSON.stringify({ok: !!window.__appZh, version: window.__appZh && window.__appZh.version, dict: window.__appZh && window.__appZh.size, rules: window.__appZh && window.__appZh.rules, stats: window.__appZh && window.__appZh.stats, errors: (window.__appZh && window.__appZh.errors && window.__appZh.errors()) || [], url: location.href' +
  (SAMPLE ? ', sample: (document.body.innerText || "").slice(0, 400)' : "") +
  "})";

async function verifyOnce() {
  const targets = await listTargets();
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl && matchesExpect(t));
  const results = [];
  for (const t of pages) {
    try {
      const api = await connect(t.webSocketDebuggerUrl);
      await api.send("Runtime.enable");
      const r = await api.send("Runtime.evaluate", { expression: VERIFY_EXPR, returnByValue: true });
      const page = JSON.parse(r.result.value || "{}");
      results.push({ url: t.url, ...page, ok: !!page.ok && (page.errors || []).length === 0 });
      api.ws.close();
    } catch (e) {
      results.push({ url: t.url, ok: false, error: e.message });
    }
  }
  fs.writeFileSync(path.join(LOG_DIR, "verify.json"), JSON.stringify(results, null, 2));
  const okCount = results.filter((r) => r.ok).length;
  log(`verify: ${okCount}/${results.length} page(s) translated`);
  return { results, ok: okCount > 0 };
}

/* target id -> { ws, send, scriptId } once attached, null while connecting */
const attached = new Map();
/* A socket that neither opens nor errors would hold its target id forever and
 * the id would never be retried. Give up on the handshake and try again. */
const ATTACH_TIMEOUT_MS = Number(process.env.APP_ZH_ATTACH_TIMEOUT || 8000);

function evalCheck(res, what) {
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    const msg = (d.exception && (d.exception.description || d.exception.value)) || d.text || "exception";
    throw new Error(`${what}: ${String(msg).split("\n")[0]}`);
  }
  return res;
}

/* Install the whole preload into a page. An engine from an earlier injector
 * (or an older translator.js) is disposed first, so code changes take effect
 * without reloading the page. */
async function installPreload(send, tid) {
  let prior = "none";
  try {
    const r = evalCheck(
      await send("Runtime.evaluate", {
        expression:
          '(() => { const e = window.__appZh; if (!e) return "none"; if (typeof e.dispose === "function") { e.dispose(); return "disposed"; } return "old"; })()',
        returnByValue: true,
      }),
      "dispose"
    );
    prior = (r && r.result && r.result.value) || "none";
    if (prior === "old") log(`WARN: ${tid} runs an older translator without dispose(); reload the page to update it`);
  } catch (e) {
    log(`WARN: dispose failed on ${tid}: ${e.message}`);
  }
  evalCheck(await send("Runtime.evaluate", { expression: preload, returnByValue: true }), "preload");
  return prior;
}

function attach(t) {
  attached.set(t.id, null);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const msgId = ++id;
      const timer = setTimeout(() => {
        if (pending.has(msgId)) { pending.delete(msgId); rej(new Error(`timeout ${method}`)); }
      }, 10000);
      pending.set(msgId, { res, rej, timer });
      try { ws.send(JSON.stringify({ id: msgId, method, params })); }
      catch (e) { clearTimeout(timer); pending.delete(msgId); rej(e); }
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
    clearTimeout(p.timer);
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
      await installPreload(send, t.id);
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
 * runs on new documents, then dispose the old engine and install the new one.
 * The translator source is part of the pack, so code changes apply too. */
async function reloadAll() {
  for (const [tid, conn] of attached) {
    if (!conn) continue;
    try {
      if (conn.scriptId) {
        try { await conn.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: conn.scriptId }); } catch {}
      }
      const added = await conn.send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
      conn.scriptId = added && added.identifier ? added.identifier : null;
      const prior = await installPreload(conn.send, tid);
      log(`reloaded ${tid} (${prior})`);
    } catch (e) {
      log(`reload failed ${tid}: ${e.message}`);
    }
  }
}

/* Co-operative stop: dispose every page engine, then let the loop exit. */
async function stopPages() {
  for (const [tid, conn] of attached) {
    if (!conn) continue;
    try {
      /* Do not let a wedged page hold up the shutdown: give the dispose call
       * two seconds and close the socket either way. */
      await Promise.race([
        conn.send("Runtime.evaluate", {
          expression: '(() => { if (window.__appZh && window.__appZh.dispose) return window.__appZh.dispose(); return -1; })()',
          returnByValue: true,
        }),
        sleep(2000),
      ]);
      log(`disposed ${tid}`);
    } catch (e) {
      log(`dispose failed ${tid}: ${e.message}`);
    }
    try { conn.ws.close(); } catch {}
  }
  attached.clear();
}

function stopRequested() {
  try {
    if (!fs.existsSync(STOP_FILE)) return false;
    const want = Number(String(fs.readFileSync(STOP_FILE, "utf8")).trim().split(/\r?\n/)[0]);
    try { fs.unlinkSync(STOP_FILE); } catch {}
    if (want === process.pid) return true;
    if (want && !alive(want)) return false;
    log(`stop: ignoring request for pid ${want}`);
    return false;
  } catch {
    return false;
  }
}

let expectWarned = false;

async function loop() {
  writePid();
  process.on("exit", cleanupPid);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, async () => { await stopPages(); cleanupPid(); process.exit(0); });
  }
  log(
    `injector started (pid ${process.pid}, ${Object.keys(dict).length} entries, ${rules.length} rules, port ${PORT}` +
      `${EXPECT ? `, expect ${EXPECT}` : ""})`
  );
  let lastSig = "";
  let idle = 0;
  while (true) {
    if (stopRequested()) {
      log("stop requested, disposing pages");
      await stopPages();
      cleanupPid();
      process.exit(0);
    }
    try {
      const targets = await listTargets();
      const all = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
      const pages = all.filter(matchesExpect);
      if (expectRe && all.length && !pages.length && !expectWarned) {
        expectWarned = true;
        log(`WARN: ${all.length} page(s) on port ${PORT} but none match --expect ${EXPECT}; not attaching`);
      }
      if (pages.length) expectWarned = false;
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
  verifyOnce()
    .then((r) => process.exit(r.ok ? 0 : 1))
    .catch((e) => { log(`verify error: ${e.message}`); process.exit(1); });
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
