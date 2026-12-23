#!/usr/bin/env node
// rules-check — every rule declares a gate, and every gate is a declared rule.
//
// The failure this prevents is the one that made this project's standard unusable: a document
// listed 40 rules, the code enforced 24, and nobody noticed because nothing compared the two
// lists. A rule without a gate is decoration. A gate without a rule is a surprise the author
// cannot find in the standard.
//
// Both directions are checked against `docguard.mjs --rules` and the standard document named by
// `standardDoc` in the config. A gate is declared when it appears as a backticked id in a row
// that also carries a severity (FAIL or WARN), so no second registry has to be maintained.
// Numeric limits are compared the same way: the number in the gate's row must equal the number
// the gate enforces.
//
// Usage: node scripts/rules-check.mjs

import { readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig, LIMITS } from "./lib/config.mjs";

const ROOT = process.cwd();
const cfg = loadConfig(ROOT);
if (!cfg) {
  console.error("rules-check: no docguard config found; run node scripts/docguard.mjs --init");
  process.exit(2);
}
if (!cfg.standardDoc) {
  console.error(
    "rules-check: config has no `standardDoc`; without it there is no rule list to compare against.\n" +
    "Set it to the document that lists every rule with its gate id.",
  );
  process.exit(2);
}

const standardPath = join(ROOT, cfg.standardDoc);
if (!existsSync(standardPath)) {
  console.error(`rules-check: standardDoc ${cfg.standardDoc} does not exist`);
  process.exit(1);
}

const standard = readFileSync(standardPath, "utf8");

// Two directions, two different shapes of evidence.
//
// Declared: a backticked id that sits in a table row alongside a severity (FAIL or WARN). That
// is how the standard promises enforcement, and a backticked filename or config key never
// matches. Implemented: whatever `docguard.mjs --rules` prints.
const declared = new Set();
for (const line of standard.split("\n")) {
  const row = /^\|\s*`([a-z][a-z0-9-]*)`\s*\|\s*(FAIL|WARN)\s*\|/.exec(line.trim());
  if (row) declared.add(row[1]);
}

const scriptPath = join(ROOT, "scripts/docguard.mjs");
if (!existsSync(scriptPath)) {
  console.error("rules-check: scripts/docguard.mjs does not exist");
  process.exit(1);
}
const implemented = new Set(
  execFileSync("node", [scriptPath, "--rules"], { cwd: ROOT }).toString().trim().split("\n").filter(Boolean),
);

const documentedNotImplemented = [...declared].filter((id) => !implemented.has(id));
const implementedNotDocumented = [...implemented].filter((id) => !declared.has(id));

let bad = 0;
if (documentedNotImplemented.length) {
  console.log(`  rule(s) in ${cfg.standardDoc} with no gate: ${documentedNotImplemented.join(", ")}`);
  bad += documentedNotImplemented.length;
}
if (implementedNotDocumented.length) {
  console.log(`  gate(s) with no rule in ${cfg.standardDoc}: ${implementedNotDocumented.join(", ")}`);
  bad += implementedNotDocumented.length;
}

// Limits written in the standard must equal the limits the code enforces. Two sources of one
// number mean one of them is lying, and the reader believes the prose.
//
// The value is read from the gate id that sits in the same row, so no second registry is needed:
// `| Sentence length, hard | 40 words | sentence-long |` states 40 and the gate enforces 40.
const GATE_LIMIT = {
  "sentence-long": LIMITS.sentenceHard,
  "sentence-target": LIMITS.sentence,
  "paragraph-long": LIMITS.paragraph,
  "bullet-long": LIMITS.paragraph,
  "cell-long": LIMITS.cell,
  "row-long": LIMITS.row,
  "prose-long": LIMITS.prose,
  "prose-list": LIMITS.listRun,
  "diagram-flow": LIMITS.flowMarkers,
  "diagram-section": cfg.mermaid?.sectionMaxLines,
};
for (const line of standard.split("\n")) {
  const row = /^\|\s*[^|]+\|\s*(\d+)[^|]*\|\s*`([a-z][a-z0-9-]*)`\s*\|/.exec(line.trim());
  if (!row) continue;
  const stated = Number(row[1]);
  const gate = row[2];
  if (!(gate in GATE_LIMIT)) continue;
  if (GATE_LIMIT[gate] !== stated) {
    console.log(`  limit for ${gate} is stated as ${stated} in ${cfg.standardDoc} but the gate enforces ${GATE_LIMIT[gate]}`);
    bad++;
  }
}

if (bad) {
  console.log(`rules-check: FAIL (${bad} mismatch(es))`);
  process.exit(1);
}
console.log(`rules-check: PASS (${implemented.size} gate(s), all declared in ${relative(ROOT, standardPath)})`);
