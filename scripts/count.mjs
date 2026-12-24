// Prints the real dictionary and rule counts for a preset, so the numbers in
// README / docs / the GitHub description can be kept in sync.
//
//   node scripts/count.mjs --preset capy [--json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : fallback;
};

const PRESET = arg("--preset", "capy");
const DIR = path.join(ROOT, "presets", PRESET);
const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));

const entries = Object.keys(read("dict.json")).length;
const rules = read("rules.json").length;

if (process.argv.includes("--json")) console.log(JSON.stringify({ preset: PRESET, entries, rules }));
else console.log(`${PRESET}: ${entries} entries, ${rules} rules`);
