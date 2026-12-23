/* CDP injector: attaches the runtime translator to a running Electron app.
 *
 *   node inject.mjs                 keep translating (long running)
 *   node inject.mjs --dump          write the untranslated on-screen strings to logs/dom-strings.json
 *   node inject.mjs --verify        write what the page reports to logs/verify.json
 *
 * Port comes from APP_ZH_PORT (default 9229). Dictionary and rules are read from
 * this folder: dict.json and rules.json.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.APP_ZH_HOME || HERE;
const TRANSLATOR = path.join(HERE, "translator.js");
const LOG_DIR = path.join(DIR, "logs");
const LOG = path.join(LOG_DIR, "inject.log");
const PORT = Number(process.env.APP_ZH_PORT || 9229);
const DUMP = process.argv.includes("--dump");
const VERIFY = process.argv.includes("--verify");

fs.mkdirSync(LOG_DIR, { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()}  ${msg}\n`;
  try { fs.appendFileSync(LOG, line); } catch {}
  if (DUMP || VERIFY) process.stdout.write(line);
}

const dict = JSON.parse(fs.readFileSync(path.join(DIR, "dict.json"), "utf8"));
const rules = JSON.parse(fs.readFileSync(path.join(DIR, "rules.json"), "utf8"));
const translator = fs.readFileSync(TRANSLATOR, "utf8");
const preload =
  `window.__APP_ZH_DICT = ${JSON.stringify(dict)};\n` +
  `window.__APP_ZH_RULES = ${JSON.stringify(rules)};\n` +
  translator;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`list ${res.status}`);
  return res.json();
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

const DUMP_EXPR = `(() => {
  const out = new Map();
  const add = (s) => {
    const t = String(s || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 160) return;
    if (!/[A-Za-z]{2}/.test(t)) return;
    if (/[\\u4e00-\\u9fff]/.test(t)) return;
    if (/^[-\\d\\s.,%:/+]+$/.test(t)) return;
    out.set(t, (out.get(t) || 0) + 1);
  };
  const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "CODE", "PRE"]);
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, null);
  let n = w.nextNode();
  while (n) {
    if (n.nodeType === 3) {
      const p = n.parentElement;
      if (p && !skip.has(p.tagName)) add(n.nodeValue);
    } else {
      for (const a of ["placeholder", "title", "aria-label", "alt"]) {
        const v = n.getAttribute && n.getAttribute(a);
        if (v) add(v);
      }
    }
    n = w.nextNode();
  }
  return JSON.stringify([...out.entries()].sort((a, b) => b[1] - a[1]));
})()`;

async function dumpOnce() {
  const targets = await listTargets();
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const collected = new Map();
  for (const t of pages) {
    try {
      const api = await connect(t.webSocketDebuggerUrl);
      await api.send("Runtime.enable");
      const r = await api.send("Runtime.evaluate", { expression: DUMP_EXPR, returnByValue: true });
      for (const [s, c] of JSON.parse(r.result.value || "[]")) collected.set(s, (collected.get(s) ?? 0) + c);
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
  const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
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

const attached = new Map();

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
    try {
      await send("Page.enable");
      await send("Runtime.enable");
      await send("Page.addScriptToEvaluateOnNewDocument", { source: preload });
      await send("Runtime.evaluate", { expression: preload, returnByValue: true });
      log(`attached ${t.id} ${t.url}`);
      attached.set(t.id, ws);
    } catch (e) {
      log(`attach failed ${t.id}: ${e.message}`);
      try { ws.close(); } catch {}
      attached.delete(t.id);
    }
  });

  ws.addEventListener("close", () => { attached.delete(t.id); log(`detached ${t.id}`); });
  ws.addEventListener("error", () => {});
}

async function loop() {
  log(`injector started (${Object.keys(dict).length} entries, ${rules.length} rules, port ${PORT})`);
  let lastSig = "";
  while (true) {
    try {
      const targets = await listTargets();
      const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
      const sig = pages.map((p) => p.id).join(",");
      if (sig !== lastSig) { log(`pages: ${pages.map((p) => p.url).join(" | ") || "-"}`); lastSig = sig; }
      for (const p of pages) if (!attached.has(p.id)) attach(p);
    } catch {
      // app closed or port not up yet
    }
    await sleep(2000);
  }
}

if (VERIFY) {
  verifyOnce().then(() => process.exit(0)).catch((e) => { log(`verify error: ${e.message}`); process.exit(1); });
} else if (DUMP) {
  dumpOnce().then(() => process.exit(0)).catch((e) => { log(`dump error: ${e.message}`); process.exit(1); });
} else {
  loop();
}
