// Lint a preset: dictionary shape, duplicates, identity entries and rule safety.
//
//   node scripts/lint-preset.mjs --preset capy [--strict]
//
// Duplicates, broken rules and unanchored rules are errors. Identity entries
// (key === value) are reported as warnings because brand names are kept in
// English on purpose; --strict turns those warnings into errors too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const PRESET = arg("--preset", "capy");
const STRICT = process.argv.includes("--strict");
const DIR = path.join(ROOT, "presets", PRESET);
const norm = (s) => String(s).replace(/\s+/g, " ").trim();

let errors = 0;
let warnings = 0;
const fail = (m) => { errors++; console.log(`ERROR ${m}`); };
const warn = (m) => { if (STRICT) { errors++; console.log(`ERROR ${m}`); } else { warnings++; console.log(`WARN  ${m}`); } };

function readJson(file, label) {
  if (!fs.existsSync(file)) { fail(`${label} not found: ${file}`); return null; }
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { fail(`${label} is not valid JSON: ${e.message}`); return null; }
}

/* JSON.parse silently keeps only the last of two identical keys, so a real
 * duplicate in the file can only be found by scanning the raw text. */
function rawTopLevelKeys(text) {
  const keys = [];
  let depth = 0;
  let i = 0;
  let inStr = false;
  let buf = "";
  let expectKey = false;
  while (i < text.length) {
    const ch = text[i];
    if (inStr) {
      if (ch === "\\") { buf += ch + text[i + 1]; i += 2; continue; }
      if (ch === '"') {
        inStr = false;
        if (depth === 1 && expectKey) { keys.push(buf); expectKey = false; }
      } else buf += ch;
      i++;
      continue;
    }
    if (ch === '"') { inStr = true; buf = ""; i++; continue; }
    if (ch === "{") { depth++; if (depth === 1) expectKey = true; i++; continue; }
    if (ch === "}") { depth--; i++; continue; }
    if (ch === "," && depth === 1) expectKey = true;
    i++;
  }
  return keys;
}

const dictFile = path.join(DIR, "dict.json");
if (fs.existsSync(dictFile)) {
  const raw = fs.readFileSync(dictFile, "utf8");
  const seen = new Set();
  const dups = new Set();
  for (const k of rawTopLevelKeys(raw)) {
    if (seen.has(k)) dups.add(k);
    seen.add(k);
  }
  for (const k of dups) fail(`dict.json declares the key "${k}" more than once`);
}

const dict = readJson(dictFile, "dict.json");
let dictCount = 0;
if (dict) {
  if (typeof dict !== "object" || Array.isArray(dict)) {
    fail("dict.json must be an object of \"English\": \"中文\"");
  } else {
    const seen = new Map();
    const identities = [];
    for (const [k, v] of Object.entries(dict)) {
      dictCount++;
      if (typeof v !== "string" || !v.trim()) { fail(`dict["${k}"] has an empty or non-string value`); continue; }
      const n = norm(k);
      if (!n) { fail(`dict key "${k}" is empty after trimming`); continue; }
      if (seen.has(n)) fail(`duplicate key after normalising whitespace: "${k}" and "${seen.get(n)}"`);
      else seen.set(n, k);
      if (k !== k.trim()) warn(`dict key "${k}" has outer whitespace`);
      if (n === norm(v)) identities.push(k);
    }
    if (identities.length) {
      warn(`${identities.length} identity entry/entries (key === value): ${identities.join(", ")}`);
    }
  }
}

const rules = readJson(path.join(DIR, "rules.json"), "rules.json");
let ruleCount = 0;
if (rules) {
  if (!Array.isArray(rules)) {
    fail("rules.json must be an array of [\"regex\", \"template\"]");
  } else {
    ruleCount = rules.length;
    rules.forEach((r, i) => {
      const label = `rules[${i}]`;
      if (!Array.isArray(r) || r.length !== 2 || typeof r[0] !== "string" || typeof r[1] !== "string") {
        fail(`${label} must be ["regex", "template"]`);
        return;
      }
      let re;
      try { re = new RegExp(r[0]); } catch (e) { fail(`${label} does not compile: ${e.message}`); return; }
      if (!(r[0].startsWith("^") && r[0].endsWith("$"))) fail(`${label} is not anchored with ^...$: ${r[0]}`);
      const groups = new RegExp(`${r[0]}|`).exec("").length - 1;
      const used = [...r[1].matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      for (const g of used) if (g > groups) fail(`${label} template uses $${g} but the pattern has ${groups} group(s)`);
      if (/^\^\(\.\+\)/.test(r[0])) warn(`${label} starts with an unconstrained (.+): ${r[0]}`);
      if (re.test("a") && re.test("b") && re.test("")) fail(`${label} matches everything: ${r[0]}`);
    });
  }
}

const total = errors;
console.log(
  `\npreset ${PRESET}: ${dictCount} entries, ${ruleCount} rules, ${errors} error(s), ${warnings} warning(s)`
);
process.exit(total ? 1 : 0);
