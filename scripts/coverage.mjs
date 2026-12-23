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
const PORT = Number(arg("--port", process.env.APP_ZH_PORT || 9229));
const PRESET_DIR = path.join(ROOT, "presets", PRESET);
const LOG_DIR = path.join(PRESET_DIR, "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

const routesFile = path.join(PRESET_DIR, "routes.json");
const allRoutes = fs.existsSync(routesFile) ? JSON.parse(fs.readFileSync(routesFile, "utf8")) : [];
const only = arg("--only", null);
const routes = only ? only.split(",").map((s) => s.trim()) : allRoutes;
if (!routes.length) { console.error("no routes: add presets/" + PRESET + "/routes.json"); process.exit(1); }

const KEEP = new Set((arg("--keep", "") || "").split(",").filter(Boolean));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DUMP = `(() => {
  const out = new Set();
  const add = (s) => {
    const t = String(s || "").replace(/\\s+/g, " ").trim();
    if (!t || t.length > 160) return;
    if (!/[A-Za-z]{2}/.test(t)) return;
    if (/[\\u4e00-\\u9fff]/.test(t)) return;
    if (/^[-\\d\\s.,%:/+]+$/.test(t)) return;
    out.add(t);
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
  return JSON.stringify([...out]);
})()`;

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
if (!page) throw new Error("no page target; is the app running with the debug port?");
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
for (const route of routes) {
  await ev(`history.pushState({}, "", ${JSON.stringify(route)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
  await sleep(2200);
  let rows = [];
  try { rows = JSON.parse((await ev(DUMP)) || "[]"); } catch {}
  const real = rows.filter((s) => !KEEP.has(s) && !/^\d/.test(s) && !/@/.test(s) && !/^https?:/.test(s));
  report[route] = { total: rows.length, real: real.length, sample: real.slice(0, 15) };
  for (const s of real) left.set(s, (left.get(s) ?? 0) + 1);
  console.log(`${route} -> ${real.length}/${rows.length}`);
}

fs.writeFileSync(path.join(LOG_DIR, "coverage.json"), JSON.stringify({ report, remaining: [...left.entries()].sort((a, b) => b[1] - a[1]) }, null, 2));
await ev(`history.pushState({}, "", ${JSON.stringify(original)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
await sleep(600);
ws.close();
console.log(`remaining unique strings: ${left.size} -> ${path.join(LOG_DIR, "coverage.json")}`);
