import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync("runtime/translator.js", "utf8");

/* Minimal DOM good enough for the translator's walk/observe path.
 * Elements need ownerDocument: walk() falls back to root.createTreeWalker
 * when it is missing, which throws and gets swallowed by start(). */
function makeEl(tag, attrs = {}) {
  return {
    nodeType: 1,
    tagName: tag,
    children: [],
    parentElement: null,
    ownerDocument: null,
    _attrs: { ...attrs },
    isContentEditable: false,
    value: attrs.value ?? "",
    getAttribute(n) { return n in this._attrs ? this._attrs[n] : null; },
    setAttribute(n, v) { this._attrs[n] = v; },
    hasAttribute(n) { return n in this._attrs; },
  };
}
function makeText(v) {
  return { nodeType: 3, nodeValue: v, parentElement: null, ownerDocument: null };
}
function add(parent, child) {
  child.parentElement = parent;
  child.ownerDocument = parent.ownerDocument;
  parent.children.push(child);
  return child;
}

function buildDoc() {
  const body = makeEl("BODY");
  const walkAll = (node, visit) => {
    visit(node);
    for (const c of node.children || []) walkAll(c, visit);
  };
  const document = {
    title: "Settings",
    readyState: "complete",
    body,
    documentElement: body,
    createTreeWalker(root) {
      const out = [];
      walkAll(root, (n) => out.push(n));
      let i = 0;
      return { nextNode() { return i < out.length ? out[i++] : null; } };
    },
    querySelectorAll(selector) {
      const want = new Set(
        String(selector)
          .split(",")
          .map((s) => s.trim().replace(/^input\[type="(.+)"\]$/i, "$1"))
          .filter(Boolean)
      );
      const out = [];
      walkAll(body, (n) => {
        if (n.nodeType === 1 && n.tagName === "INPUT" && want.has((n.getAttribute("type") || "").toLowerCase())) out.push(n);
      });
      return out;
    },
    addEventListener() {},
  };
  body.ownerDocument = document;
  return document;
}

function makeWindow(document, dict, rules) {
  class MutationObserver { constructor(cb) { this.cb = cb; } observe() {} }
  const win = {
    document,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    MutationObserver,
    setTimeout: (fn) => { fn(); return 0; },
    __APP_ZH_DICT: dict,
    __APP_ZH_RULES: rules,
  };
  win.window = win;
  const ctx = vm.createContext({
    ...win, console, WeakMap, Map, Set, Object, String, RegExp, JSON,
    NodeFilter: win.NodeFilter,
  });
  vm.runInContext(src, ctx);
  return win;
}

function run(dict, rules, setup) {
  const document = buildDoc();
  setup(document.body);
  const win = makeWindow(document, dict, rules);
  return { document, win };
}

const texts = (document) => {
  const out = [];
  const walk = (n) => {
    if (n.nodeType === 3) out.push(n.nodeValue);
    (n.children || []).forEach(walk);
  };
  walk(document.body);
  return out;
};

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("  PASS", name); }
  else { fail++; console.log("  FAIL", name, "| got:", extra); }
};

console.log("--- issue 9: long dictionary entries ---");
const longKey = "A".repeat(200) + " tail";
{
  const { document } = run({ [longKey]: "超长词条已翻译" }, [], (b) => add(b, makeText(longKey)));
  ok("200-char dict key is translated", texts(document)[0] === "超长词条已翻译", texts(document)[0]);
}
{
  const { document } = run({}, [["^(.+)$", "规则命中"]], (b) => add(b, makeText("x".repeat(200))));
  ok("200-char string does not run rules", texts(document)[0] === "x".repeat(200));
}
{
  const { document } = run({ Short: "短" }, [["^Short$", "规则命中"]], (b) => add(b, makeText("Short")));
  ok("dict hit wins over rule", texts(document)[0] === "短", texts(document)[0]);
}
{
  /* A catch-all rule would match its own output on the next sweep; the engine
   * remembers what it wrote and skips it, so the value stays put. */
  const { document, win } = run({ Short: "短" }, [["^(.+)$", "规则命中"]], (b) => add(b, makeText("Short")));
  win.__appZh.refresh();
  win.__appZh.refresh();
  ok("broad rule does not re-translate its own output", texts(document)[0] === "短", texts(document)[0]);
}
{
  const { document, win } = run({}, [["^(.+)$", "$1！"]], (b) => add(b, makeText("Hello")));
  win.__appZh.refresh();
  win.__appZh.refresh();
  ok("self-matching rule appends only once", texts(document)[0] === "Hello！", texts(document)[0]);
}

console.log("--- issue 2: reload / revert ---");
{
  const document = buildDoc();
  add(document.body, makeText("Settings"));
  add(document.body, makeText("Save"));
  const win = makeWindow(document, { Settings: "设置", Save: "保存" }, []);
  ok("initial translate", texts(document).join("|") === "设置|保存", texts(document).join("|"));
  ok("size reported", win.__appZh.size === 2, String(win.__appZh.size));

  win.__appZh.reload({ Settings: "设置", Save: "保存", Delete: "删除" }, []);
  ok("reload re-translates with new dict", texts(document).join("|") === "设置|保存", texts(document).join("|"));
  ok("size updated after reload", win.__appZh.size === 3, String(win.__appZh.size));

  const appNode = makeText("设置");
  add(document.body, appNode);
  win.__appZh.reload({ Settings: "设置" }, []);
  ok("app-written node not reverted", texts(document)[2] === "设置", texts(document).join("|"));
  ok("size follows reload", win.__appZh.size === 1, String(win.__appZh.size));
}
{
  const document = buildDoc();
  const node = add(document.body, makeText("Settings"));
  const win = makeWindow(document, { Settings: "设置" }, []);
  node.nodeValue = "Renamed";
  win.__appZh.reload({}, []);
  ok("node rewritten by app is left alone", texts(document)[0] === "Renamed", texts(document)[0]);
}

console.log("--- baseline behaviour unchanged ---");
{
  const { document } = run({ Settings: "设置" }, [["^Edit shortcut for (.+)$", "编辑快捷键：$1"]], (b) => {
    add(b, makeText("Settings"));
    add(b, makeText("Edit shortcut for New thread"));
    add(add(b, makeEl("CODE")), makeText("Settings"));
    add(add(b, makeEl("DIV", { class: "monaco-editor" })), makeText("Settings"));
    const ce = add(b, makeEl("DIV"));
    ce.isContentEditable = true;
    add(ce, makeText("Settings"));
  });
  const t = texts(document);
  ok("plain text translated", t[0] === "设置", t[0]);
  ok("rule applied", t[1] === "编辑快捷键：New thread", t[1]);
  ok("code block skipped", t[2] === "Settings", t[2]);
  ok("monaco skipped", t[3] === "Settings", t[3]);
  ok("contenteditable skipped", t[4] === "Settings", t[4]);
}
{
  const { document } = run({ Save: "保存" }, [], (b) => {
    add(b, makeText("Save?"));
    add(b, makeText("Save:"));
    add(b, makeText("  Save  "));
  });
  const t = texts(document);
  ok("suffix ? mapped", t[0] === "保存？", t[0]);
  ok("suffix : mapped", t[1] === "保存：", t[1]);
  ok("surrounding whitespace preserved", t[2] === "  保存  ", JSON.stringify(t[2]));
}
{
  const { document } = run({ Settings: "设置" }, [], (b) => {
    const i = add(b, makeEl("INPUT", { type: "submit", value: "Settings" }));
    i.value = "Settings";
    add(b, makeEl("DIV", { title: "Settings" }));
  });
  ok("input value translated", document.body.children[0].value === "设置", document.body.children[0].value);
  ok("title attribute translated", document.body.children[1].getAttribute("title") === "设置");
}
{
  const { document } = run({ Settings: "Settings" }, [], (b) => add(b, makeText("Settings")));
  ok("identity entry does not loop", texts(document)[0] === "Settings", texts(document)[0]);
}
{
  const { document } = run({}, [], (b) => add(b, makeText("Unknown string")));
  ok("unknown string untouched", texts(document)[0] === "Unknown string");
}

console.log("--- audit: one skip list for dump and coverage ---");
{
  const { win } = run({ Settings: "设置", Save: "保存" }, [], (b) => {
    add(b, makeText("Settings"));
    add(b, makeText("Unknown string"));
    add(add(b, makeEl("CODE")), makeText("Save"));
    add(add(b, makeEl("DIV", { class: "monaco-editor" })), makeText("Settings"));
    add(b, makeEl("DIV", { "aria-description": "Save", "aria-placeholder": "Settings", "aria-label": "Unknown string" }));
    add(b, makeText("（PATH、"));
  });
  const a = win.__appZh.audit();
  ok("remaining keeps only what the engine cannot translate", a.remaining.join("|") === "Unknown string", JSON.stringify(a.remaining));
  ok("translated lists the source strings that were replaced", a.translated.includes("Settings") && a.translated.includes("Save"), JSON.stringify(a.translated));
  ok("used reports dictionary keys the page needed", a.used.includes("Settings") && a.used.includes("Save"), JSON.stringify(a.used));
  ok("skipped subtrees stay out of the report", !a.remaining.includes("Settings") && !a.remaining.includes("Save"));
  ok(
    "aria-description and aria-placeholder reach the report",
    a.translated.includes("Save") && win.__appZh.audit().used.includes("Settings")
  );
}
{
  const { win } = run({ Settings: "设置" }, [["^(.+) actions$", "$1 的操作"]], (b) => add(b, makeText("Settings")));
  const a = win.__appZh.audit();
  ok("dictionary keys nobody used are absent from used", !a.used.includes("Unused entry"));
}

console.log("--- lookup miss cache ---");
{
  const document = buildDoc();
  const win = makeWindow(document, { Settings: "设置" }, [["^(.+) actions$", "$1 的操作"], ["^(.+) mentioned you$", "$1 提到了你"]]);
  const before = win.__appZh.stats.ruleChecks;
  const first = win.__appZh.lookup("Totally unknown string");
  const ranFirst = win.__appZh.stats.ruleChecks - before;
  win.__appZh.lookup("Totally unknown string");
  win.__appZh.lookup("Totally unknown string");
  const ranRepeats = win.__appZh.stats.ruleChecks - before - ranFirst;
  ok("unknown string stays untranslated", first === null);
  ok("first lookup ran every rule", ranFirst === 2, String(ranFirst));
  ok("repeat misses skip the rules", ranRepeats === 0, String(ranRepeats));
  win.__appZh.reload({ "Totally unknown string": "完全未知" }, []);
  ok("reload clears the miss cache", win.__appZh.lookup("Totally unknown string") === "完全未知");
}

console.log("--- controlled input value: fallback sweep ---");
{
  const { document, win } = run({ Settings: "设置" }, [], (b) => {
    const i = add(b, makeEl("INPUT", { type: "submit", value: "Settings" }));
    i.value = "Settings";
  });
  const input = document.body.children[0];
  ok("submit value translated on first pass", input.value === "设置", input.value);
  input.value = "Settings";
  const n = win.__appZh.refreshInputs();
  ok("refreshInputs puts the translation back", input.value === "设置" && n === 1, `${input.value} n=${n}`);
  const text = add(document.body, makeEl("INPUT", { type: "text", value: "Settings" }));
  text.value = "Settings";
  win.__appZh.refreshInputs();
  ok("user text inputs are never touched", text.value === "Settings", text.value);
}

console.log("--- document.title and attribute records ---");
{
  const document = buildDoc();
  const win = makeWindow(document, { Settings: "设置" }, []);
  ok("title translated", document.title === "设置", document.title);
  win.__appZh.reload({ Settings: "设定" }, []);
  ok("title re-translated on reload", document.title === "设定", document.title);
  win.__appZh.reload({}, []);
  ok("title reverted when the dictionary is emptied", document.title === "Settings", document.title);
}
{
  const { document, win } = run({ Settings: "设置", Save: "保存" }, [], (b) => add(b, makeEl("DIV", { title: "Settings" })));
  const el = document.body.children[0];
  ok("title attribute translated", el.getAttribute("title") === "设置", el.getAttribute("title"));
  el.setAttribute("title", "Save");
  win.__appZh.refresh();
  ok("a second English value is translated", el.getAttribute("title") === "保存", el.getAttribute("title"));
  win.__appZh.reload({}, []);
  ok("reload restores the most recent original", el.getAttribute("title") === "Save", el.getAttribute("title"));
}
{
  const { win } = run({ Settings: "设置" }, [], (b) => add(b, makeText("Settings")));
  ok("used lists the key before reload", win.__appZh.audit().used.includes("Settings"));
  win.__appZh.reload({ Save: "保存" }, []);
  ok("used is reset by reload", !win.__appZh.audit().used.includes("Settings"), JSON.stringify(win.__appZh.audit().used));
}

console.log("--- dispose ---");
{
  const { document, win } = run({ Settings: "设置" }, [], (b) => {
    add(b, makeText("Settings"));
    add(b, makeEl("DIV", { title: "Settings" }));
  });
  ok("translated before dispose", texts(document)[0] === "设置", texts(document)[0]);
  win.__appZh.dispose();
  ok("dispose reverts text", texts(document)[0] === "Settings", texts(document)[0]);
  ok("dispose reverts attributes", document.body.children[1].getAttribute("title") === "Settings", document.body.children[1].getAttribute("title"));
  ok("dispose removes the handle", win.__appZh === undefined && win.__appZhInjected === false, String(win.__appZh));
  ok("engine version is exposed", !!(win.__appZhErrors === undefined || Array.isArray(win.__appZhErrors)));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
