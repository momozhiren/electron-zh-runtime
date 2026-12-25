// Coverage sweep: visit routes inside the running app and count what is still English.
//
//   node scripts/coverage.mjs --preset capy [--port 9229] [--only /settings/import,/issues]
//
// Writes <preset>/logs/coverage.json with a per-route breakdown and the full list of
// remaining strings, so you know exactly which dictionary entries are missing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const PRESET = arg("--preset", "capy");
const PRESET_DIR = path.join(ROOT, "presets", PRESET);
const LOG_DIR = path.join(PRESET_DIR, "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

/* The launcher may have moved off the preset's starting port; it records the
 * port it actually used in logs/active.json. */
function activePort() {
  try { return Number(JSON.parse(fs.readFileSync(path.join(LOG_DIR, "active.json"), "utf8")).port) || 0; }
  catch { return 0; }
}
const PORT = Number(arg("--port", 0) || activePort() || process.env.APP_ZH_PORT || 9229);

const routesFile = path.join(PRESET_DIR, "routes.json");
const allRoutes = fs.existsSync(routesFile) ? JSON.parse(fs.readFileSync(routesFile, "utf8")) : [];
const only = arg("--only", null);
const routes = only ? only.split(",").map((s) => s.trim()) : allRoutes;
if (!routes.length) { console.error("no routes: add presets/" + PRESET + "/routes.json"); process.exit(1); }

const KEEP = new Set((arg("--keep", "") || "").split(",").filter(Boolean));
const presetFile = path.join(PRESET_DIR, "preset.json");
let EXPECT = "";
if (fs.existsSync(presetFile)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(presetFile, "utf8"));
    for (const k of cfg.keep || []) KEEP.add(k);
    if (typeof cfg.expect === "string") EXPECT = cfg.expect;
  } catch {}
}
const expectRe = EXPECT ? new RegExp(EXPECT) : null;

/* Only a full "user@example.com" shaped string is a contact detail; anything
 * else containing @ (@mention, Invite by @handle) is real UI copy. */
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* The engine owns the skip rules, the attribute list and the dictionary, so the
 * sweep reads window.__appZh.audit() rather than keeping a second copy. The
 * fallback mirrors the engine (same tags, same classes, same six attributes)
 * for when the translator is not attached to the page yet. */
const FALLBACK_SCAN = `(() => {
  const out = new Set();
  const add = (s) => {
    const t = String(s || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 400) return;
    if (!/[A-Za-z]{2}/.test(t)) return;
    if (/[\\u4e00-\\u9fff]/.test(t)) return;
    if (/[\\u3000-\\u303f\\uff00-\\uffef]/.test(t)) return;
    if (/^[-\\d\\s.,%:/+]+$/.test(t)) return;
    out.add(t);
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
      if (n.tagName === "INPUT") {
        const ty = (n.getAttribute("type") || "").toLowerCase();
        if (ty === "submit" || ty === "button") add(n.value);
      }
    }
    n = w.nextNode();
  }
  return [...out];
})()`;

const AUDIT_EXPR = `(() => {
  if (window.__appZh && typeof window.__appZh.audit === "function") {
    try {
      const a = window.__appZh.audit();
      return JSON.stringify({ rows: a.remaining, used: a.used || [] });
    } catch (e) {}
  }
  return JSON.stringify({ rows: ${FALLBACK_SCAN}, used: [] });
})()`;

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const matches = (t) => !expectRe || expectRe.test(t.url || "") || expectRe.test(t.title || "");
const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl && matches(t));
if (!page) throw new Error(`no page target matching ${EXPECT || "any url"}; is the app running with the debug port ${PORT}?`);
const original = new URL(page.url).pathname;

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  const p = m.id && pending.get(m.id);
  if (p) { pending.delete(m.id); p(m.result); }
});
const send = (method, params = {}) => new Promise((r) => {
  const i = ++id;
  pending.set(i, r);
  ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.value;

await send("Runtime.enable");

const report = {};
const left = new Map();
const used = new Set();
for (const route of routes) {
  await ev(`history.pushState({}, "", ${JSON.stringify(route)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
  await sleep(2200);
  let res = { rows: [], used: [] };
  try { res = JSON.parse((await ev(AUDIT_EXPR)) || "{}"); } catch {}
  const rows = res.rows || [];
  for (const k of res.used || []) used.add(k);
  /* audit() already dropped pure numbers and dates; a leading digit is not a
   * reason to hide "3 files" or "2 hours ago" from the report. */
  const real = rows.filter((s) => !KEEP.has(s) && !EMAIL.test(s) && !/^https?:/.test(s));
  report[route] = { total: rows.length, real: real.length, sample: real.slice(0, 15) };
  for (const s of real) left.set(s, (left.get(s) ?? 0) + 1);
  console.log(`${route} -> ${real.length}/${rows.length}`);
}

/* Entries the dictionary never supplied on any route: dead weight left over
 * from older app versions, or a translation that stopped being reachable. */
let unused = null;
const dictFile = path.join(PRESET_DIR, "dict.json");
if (used.size && fs.existsSync(dictFile)) {
  const norm = (s) => String(s).replace(/\s+/g, " ").trim();
  const dict = JSON.parse(fs.readFileSync(dictFile, "utf8"));
  unused = Object.keys(dict).filter((k) => !used.has(norm(k)));
}

fs.writeFileSync(
  path.join(LOG_DIR, "coverage.json"),
  JSON.stringify({ report, remaining: [...left.entries()].sort((a, b) => b[1] - a[1]), unused }, null, 2)
);
await ev(`history.pushState({}, "", ${JSON.stringify(original)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
await sleep(600);
ws.close();
console.log(`remaining unique strings: ${left.size} -> ${path.join(LOG_DIR, "coverage.json")}`);
if (unused) console.log(`dictionary entries never used on these routes: ${unused.length}`);
