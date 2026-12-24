/* Drives inject.mjs against a fake CDP endpoint over a real WebSocket, so the
 * hot-reload, bad-file and stop paths run for real. */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { attachWsServer } from "./min-ws.mjs";

const TMP = path.resolve("_e2e");
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(TMP, "logs"), { recursive: true });
fs.writeFileSync(path.join(TMP, "dict.json"), JSON.stringify({ Settings: "设置" }));
fs.writeFileSync(path.join(TMP, "rules.json"), JSON.stringify([]));

const received = [];
let PORT = 0;
const logPath = path.join(TMP, "logs", "inject.log");

/* A socket that accepts the TCP connection but never finishes the WebSocket
 * handshake: the injector must give up on it instead of holding the target id
 * forever. */
let hangPort = 0;
const hangSockets = [];
const hangServer = net.createServer((sock) => {
  sock.on("error", () => {});
  hangSockets.push(sock);
});
await new Promise((r) => hangServer.listen(0, "127.0.0.1", r));
hangPort = hangServer.address().port;

const httpServer = http.createServer((req, res) => {
  if (req.url === "/json/list") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify([
        {
          id: "PAGE1",
          type: "page",
          url: "capy://app/settings",
          title: "Settings",
          webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/dev/PAGE1`,
        },
        {
          id: "HANG1",
          type: "page",
          url: "capy://app/stuck",
          title: "Stuck",
          webSocketDebuggerUrl: `ws://127.0.0.1:${hangPort}/dev/HANG1`,
        },
      ])
    );
    return;
  }
  res.writeHead(404);
  res.end();
});

attachWsServer(httpServer, (conn, text) => {
  if (text === null) return;
  const msg = JSON.parse(text);
  if (msg.method === "Page.addScriptToEvaluateOnNewDocument") {
    received.push({ m: msg.method, source: msg.params.source });
    conn.send(JSON.stringify({ id: msg.id, result: { identifier: `S${received.length}` } }));
  } else if (msg.method === "Page.removeScriptToEvaluateOnNewDocument") {
    received.push({ m: msg.method, identifier: msg.params.identifier });
    conn.send(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "Runtime.evaluate") {
    received.push({ m: msg.method, source: msg.params.expression });
    conn.send(
      JSON.stringify({
        id: msg.id,
        result: { result: { value: JSON.stringify({ size: 2, rules: 0, reverted: true }) } },
      })
    );
  } else {
    received.push({ m: msg.method });
    conn.send(JSON.stringify({ id: msg.id, result: {} }));
  }
});

await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
PORT = httpServer.address().port;

const child = spawn(process.execPath, ["runtime/inject.mjs"], {
  env: { ...process.env, APP_ZH_PORT: String(PORT), APP_ZH_HOME: TMP, APP_ZH_ATTACH_TIMEOUT: "1500" },
  stdio: ["ignore", "pipe", "pipe"],
});
let out = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));

const waitFor = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

let pass = 0;
let fail = 0;
const ok = (n, c, extra = "") => {
  if (c) { pass++; console.log("  PASS", n); }
  else { fail++; console.log("  FAIL", n, "|", extra); }
};

console.log("--- attach ---");
const attachedOk = await waitFor(() =>
  received.some((r) => r.m === "Runtime.evaluate" && r.source.includes("__APP_ZH_DICT"))
);
ok("injector attached and injected", attachedOk, JSON.stringify(received.map((r) => r.m)));
const firstInject = received.find((r) => r.m === "Runtime.evaluate" && r.source.includes("__APP_ZH_DICT"));
ok("initial preload carries dict", !!firstInject && firstInject.source.includes('"Settings":"设置"'));
const scriptsBefore = received.filter((r) => r.m === "Page.addScriptToEvaluateOnNewDocument").length;
ok("new-document script registered", scriptsBefore === 1, String(scriptsBefore));

console.log("--- attach timeout ---");
const gaveUp = await waitFor(() => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("attach timeout"), 9000);
ok("a handshake that never completes is abandoned and retried", gaveUp, fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").slice(-300) : "no log");

console.log("--- hot reload ---");
fs.writeFileSync(path.join(TMP, "dict.json"), JSON.stringify({ Settings: "设置", Delete: "删除" }));
const reloaded = await waitFor(() =>
  received.some((r) => r.m === "Runtime.evaluate" && r.source.includes("__appZh.reload"))
);
ok("dict change triggered reload push", reloaded);
ok("old new-document script removed", received.some((r) => r.m === "Page.removeScriptToEvaluateOnNewDocument"));
ok(
  "new new-document script added",
  received.filter((r) => r.m === "Page.addScriptToEvaluateOnNewDocument").length > scriptsBefore
);
ok(
  "reload expression carries the new entry",
  received.some((r) => r.m === "Runtime.evaluate" && r.source.includes("Delete"))
);

console.log("--- bad file resilience ---");
fs.writeFileSync(path.join(TMP, "dict.json"), "{ not json");
const keptOk = await waitFor(
  () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("keeping previous pack")
);
ok("broken dict.json keeps previous pack", keptOk);
ok("injector still alive after bad file", child.exitCode === null, `exitCode=${child.exitCode}`);
fs.writeFileSync(path.join(TMP, "dict.json"), JSON.stringify({ Settings: "设置", Save: "保存" }));
const recovered = await waitFor(() =>
  received.some((r) => r.m === "Runtime.evaluate" && r.source.includes("__appZh.reload") && r.source.includes("Save"))
);
ok("recovers once the file is valid again", recovered);

console.log("--- wrong shape ---");
fs.writeFileSync(path.join(TMP, "dict.json"), "[]");
const shapeErr = await waitFor(
  () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("dict.json must be a JSON object")
);
ok("array-shaped dict.json is rejected instead of wiping the page", shapeErr);
ok("injector alive after wrong shape", child.exitCode === null, `exitCode=${child.exitCode}`);
fs.writeFileSync(path.join(TMP, "dict.json"), JSON.stringify({ Settings: "设置", Save: "保存" }));
const recoveredShape = await waitFor(() =>
  received.some((r) => r.m === "Runtime.evaluate" && r.source.includes("__appZh.reload") && r.source.includes("Settings"))
);
ok("recovers after the wrong shape is fixed", recoveredShape);

console.log("--- stop ---");
const pidFile = path.join(TMP, "logs", "injector.pid");
ok("pid file written by injector", fs.existsSync(pidFile));
const stopRes = spawnSync(process.execPath, ["runtime/inject.mjs", "--stop"], {
  env: { ...process.env, APP_ZH_PORT: String(PORT), APP_ZH_HOME: TMP, APP_ZH_ATTACH_TIMEOUT: "1500" },
  encoding: "utf8",
});
const stopOut = `${stopRes.stdout || ""}${stopRes.stderr || ""}`;
ok("--stop signals the injector", stopOut.includes("SIGTERM"), stopOut.trim());
const exited = await waitFor(() => child.exitCode !== null, 6000);
ok("injector exited after --stop", exited, `exitCode=${child.exitCode} out=${out.slice(-300)}`);
ok("pid file cleaned up", !fs.existsSync(pidFile));

const stopAgain = spawnSync(process.execPath, ["runtime/inject.mjs", "--stop"], {
  env: { ...process.env, APP_ZH_PORT: String(PORT), APP_ZH_HOME: TMP, APP_ZH_ATTACH_TIMEOUT: "1500" },
  encoding: "utf8",
});
const againOut = `${stopAgain.stdout || ""}${stopAgain.stderr || ""}`;
ok("second --stop is a clean no-op", stopAgain.status === 0, `${stopAgain.status} ${againOut.trim()}`);

const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
ok("log records injector start", log.includes("injector started"));
ok("console shows attach progress when run by hand", out.includes("attached ") && out.includes("injector started"), out.slice(0, 300));
ok("log records pack change", log.includes("pack changed"));

console.log(`\n${pass} passed, ${fail} failed`);
httpServer.close();
for (const s of hangSockets) { try { s.destroy(); } catch {} }
hangServer.close();
try { child.kill("SIGKILL"); } catch {}
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
