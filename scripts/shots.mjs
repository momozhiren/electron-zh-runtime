import fs from "node:fs";

const PORT = 9229;
const OUT = "D:/capy/github/electron-zh-runtime/docs/screenshots";

const shots = [
  ["settings-general", "/settings/general"],
  ["settings-appearance", "/settings/appearance"],
  ["settings-shortcuts", "/settings/shortcuts"],
  ["settings-import", "/settings/import"],
  ["settings-issue-states", "/settings/org/issue-states"],
  ["models", "/settings/models"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === "page" && t.url.includes("capy://"));
if (!page) throw new Error("no capy page");
const original = new URL(page.url).pathname;

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let id = 0;
const pending = new Map();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(e.data);
  const p = m.id && pending.get(m.id);
  if (p) { pending.delete(m.id); p(m); }
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });

await send("Page.enable");
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.result?.value;

const size = JSON.parse(await ev("JSON.stringify({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})"));
console.log("viewport", JSON.stringify(size));

fs.mkdirSync(OUT, { recursive: true });

for (const [name, route] of shots) {
  await ev(`history.pushState({}, "", ${JSON.stringify(route)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
  await sleep(2600);
  const shot = await send("Page.captureScreenshot", {
    format: "png",
    clip: { x: 380, y: 20, width: size.w - 400, height: Math.min(size.h, 900), scale: 1 },
  });
  const data = shot?.result?.data;
  if (!data) { console.log(`${name}: capture failed`, JSON.stringify(shot).slice(0, 200)); continue; }
  const file = `${OUT}/${name}.png`;
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`${name}: ${(fs.statSync(file).size / 1024).toFixed(0)} KB`);
}

await ev(`history.pushState({}, "", ${JSON.stringify(original)}); window.dispatchEvent(new PopStateEvent("popstate", { state: {} })); null`);
await sleep(800);
ws.close();
