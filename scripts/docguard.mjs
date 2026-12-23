#!/usr/bin/env node
// docguard — machine-enforced documentation standard.
//
// One command, one exit code. A rule that cannot fail is decoration, so every entry in
// STANDAR-style rule sets must appear here with a gate id, and every gate id here must be
// listed in the standard. `docguard --rules` prints the ids so the two lists can be diffed.
//
// Usage:
//   node scripts/docguard.mjs              check, exit 1 on FAIL
//   node scripts/docguard.mjs --verbose    print every finding
//   node scripts/docguard.mjs --json       machine-readable result
//   node scripts/docguard.mjs --strict     warnings count as failure too
//   node scripts/docguard.mjs --rules      print gate ids
//   node scripts/docguard.mjs --init       write a starter docguard.config.json
//   node scripts/docguard.mjs --cut        write frozen release files for the current versions
//   node scripts/docguard.mjs --write-baseline  record current state (only lowers an existing one)
//
// Baseline: `docs/.docguard-baseline.json` stores the maximum allowed violations per file.
// It may only go DOWN; `--write-baseline` records the current state once, when a rule is born.
// A file absent from the baseline must be at zero.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadConfig, documentPaths, CONFIG_NAMES, LIMITS, matchesAny,
} from "./lib/config.mjs";
import { lintShape } from "./lib/gates-shape.mjs";
import { lintDiagrams } from "./lib/gates-diagram.mjs";
import { lintLinks } from "./lib/gates-links.mjs";
import { runRelease } from "./lib/gates-release.mjs";

// Everything below runs inside `main` so an early exit can `return`. A top-level `return` is
// illegal in an ES module, and `process.exit()` truncates large piped output.
function main() {
  const ROOT = process.cwd();
  const argv = process.argv.slice(2);
  const JSON_OUT = argv.includes("--json");
  const VERBOSE = argv.includes("--verbose");
  const STRICT = argv.includes("--strict");
  const WRITE_BASELINE = argv.includes("--write-baseline");
  const PRINT_RULES = argv.includes("--rules");
  const INIT = argv.includes("--init");
  const CUT = argv.includes("--cut");

  // Resolved from this file, so `--init` finds the template whether the script lives in
  // `scripts/` of a project or in the skill directory.
  const HERE = dirname(fileURLToPath(import.meta.url));

  const GATES = [
    "abbrev-undefined", "anchor", "author", "bold-ratio", "cell-long", "changelog-entry",
    "changelog-missing", "classification", "contrast-repeat", "dash", "dead-link", "decimal-comma",
    "bullet-long", "delayed-opener", "diagram-ascii", "diagram-flow", "diagram-required", "diagram-section", "doc-line-ref", "dup-paragraph",
    "empty-cell", "fence-balance", "fence-lang", "first-person", "h1", "header-required",
    "heading-dup", "heading-level", "heading-numbered", "heading-order", "hedge-stack", "links",
    "list-marker", "mermaid-valid", "owner-role", "paragraph-long", "prose-list", "prose-long", "release-date",
    "release-drift", "release-manifest", "release-missing", "release-name", "release-version",
    "revision-log", "roadmap-code", "row-long", "secret-banner", "sentence-fragment", "sentence-long",
    "sentence-split", "sentence-target", "slop", "status-value", "summary-closer", "table-blank",
    "table-cols", "todo-marker", "vague-link",
  ];

  const STARTER_CONFIG = {
    language: "en",
    documents: [],
    standardDoc: "docs/STANDARD.md",
    ruleDocs: ["docs/STANDARD.md"],
    exclude: ["docs/archive/**"],
    header: {
      keys: { date: "Date", status: "Status", owner: "Owner", author: "Author", classification: "Classification" },
      required: ["date", "status", "owner"],
      statusValues: null,
      author: null,
      classification: null,
      classificationBanner: null,
    },
    release: { dir: "docs/releases", manifest: null },
    mermaid: { required: ["**/*FLOW*.md", "**/*SRS*.md"] },
  };

  if (PRINT_RULES) {
    process.stdout.write(`${GATES.join("\n")}\n`);
    process.exitCode = 0;
    return;
  }

  if (INIT) {
    const existing = CONFIG_NAMES.map((n) => join(ROOT, n)).find((p) => existsSync(p));
    if (!existing) {
      const target = join(ROOT, CONFIG_NAMES[0]);
      writeFileSync(target, `${JSON.stringify(STARTER_CONFIG, null, 2)}\n`);
      console.log(`docguard: wrote ${relative(ROOT, target)}`);
    } else {
      console.log(`docguard: config already exists at ${relative(ROOT, existing)}`);
    }
    // The standard is not optional: rules-check has nothing to compare against without it, and a
    // rule list that is not written down cannot be reviewed. Copy the template but never overwrite.
    const template = join(HERE, "templates", "STANDARD.md");
    const standardPath = join(ROOT, STARTER_CONFIG.standardDoc);
    if (existsSync(template) && !existsSync(standardPath)) {
      mkdirSync(dirname(standardPath), { recursive: true });
      writeFileSync(standardPath, readFileSync(template, "utf8"));
      console.log(`docguard: wrote ${relative(ROOT, standardPath)} (edit the header, then keep the rules)`);
    }
    console.log("docguard: next: node scripts/docguard.mjs --rules  (compare with the standard's gate table)");
    process.exitCode = 0;
    return;
  }

  const cfg = loadConfig(ROOT);
  if (!cfg) {
    console.error(
      `docguard: no config found. Expected one of ${CONFIG_NAMES.join(", ")}.\n` +
      `Run: node scripts/docguard.mjs --init`,
    );
    process.exitCode = 2;
    return;
  }

  // Directory reader handed to config.mjs. Two shapes from one function keeps the caller free of
  // filesystem details: names by default, subdirectory names when asked.
  const readDir = (dir, opts = {}) => {
    if (!existsSync(dir)) return [];
    const entries = readdirSync(dir, { withFileTypes: true });
    return entries.filter((d) => (opts.directories ? d.isDirectory() : d.isFile())).map((d) => d.name).sort();
  };

  // Documents under governance. A path in `exclude` is skipped by every gate.
  const all = documentPaths(ROOT, cfg, readDir);
  const files = all.filter((p) => existsSync(join(ROOT, p)) && !matchesAny(p, cfg.exclude));

  const problems = [];
  const warnings = [];

  for (const file of files) {
    const text = readFileSync(join(ROOT, file), "utf8");
    const shape = lintShape(file, text, cfg);
    const diagram = lintDiagrams(file, text, cfg);
    for (const p of [...shape.fails, ...diagram.fails]) problems.push({ file, ...p });
    for (const w of shape.warns) warnings.push({ file, ...w });
  }

  if (cfg.links !== false) {
    const links = lintLinks(ROOT, files, { checkDeadLinks: cfg.links?.dead !== false });
    for (const p of links.fails) problems.push({ file: "links", ...p });
  }

  // Release gates apply to product documents only. A rule document describes the process and is
  // revised in place; forcing it through the version-and-freeze ritual adds ceremony without a
  // reader who benefits, because nobody consumes a specific vintage of the standard.
  const releasable = files.filter((f) => !matchesAny(f, cfg.ruleDocs));
  const releases = runRelease(ROOT, cfg, releasable, { cut: CUT });
  if (releases.cuts.length) {
    console.log(`docguard: wrote ${releases.cuts.length} frozen release file(s)`);
    for (const c of releases.cuts) console.log(`  ${relative(ROOT, c)}`);
  }
  for (const p of releases.fails) problems.push({ file: "release", ...p });

  // --- baseline ------------------------------------------------------------------------------
  const baselinePath = join(ROOT, "docs/.docguard-baseline.json");
  let baseline = { files: {} };
  if (existsSync(baselinePath)) {
    try { baseline = JSON.parse(readFileSync(baselinePath, "utf8")); } catch { /* corrupt baseline is no baseline */ }
  }

  // Global findings (a dead link, a drifted release) cannot be grandfathered: they are not a
  // property of one file's shape, and a baseline entry for them would freeze a broken reference.
  // Only per-document findings go into the baseline.
  const GLOBAL_FILES = new Set(["links", "release"]);
  const byFile = new Map();
  for (const p of problems) {
    if (GLOBAL_FILES.has(p.file)) continue;
    byFile.set(p.file, (byFile.get(p.file) || 0) + 1);
  }
  const globalProblems = problems.filter((p) => GLOBAL_FILES.has(p.file));

  const over = [];
  for (const [file, count] of byFile) {
    const allowed = baseline.files?.[file] ?? 0;
    if (count > allowed) over.push({ file, count, allowed });
  }
  for (const p of globalProblems) over.push({ file: p.file, count: 1, allowed: 0, msg: `${p.rule}:${p.line} ${p.msg}` });

  if (WRITE_BASELINE) {
    // The baseline may only go down. Enforcing that here is the difference between a debt record
    // and a permanent exemption: if writing were always allowed, the next person would simply
    // re-record whatever state they found and the number would never fall.
    // First adoption writes the file for the first time: that is the one moment a non-zero number
    // is legitimate. After it exists, the baseline may only go down.
    const adopting = !existsSync(baselinePath);
    const raised = [];
    if (!adopting) {
      for (const [file, count] of byFile) {
        const allowed = baseline.files?.[file] ?? 0;
        if (count > allowed) raised.push({ file, count, allowed });
      }
    }
    if (raised.length && !argv.includes("--force")) {
      for (const r of raised) console.log(`  ${r.file}: would rise from ${r.allowed} to ${r.count}`);
      console.log("docguard: refusing to raise the baseline; fix the files, or pass --force with a reason in the commit");
      process.exitCode = 1;
      return;
    }
    const out = {
      note: "Maximum violations allowed per file. May only go down; never raise. Generated by scripts/docguard.mjs --write-baseline.",
      limits: LIMITS,
      files: Object.fromEntries([...byFile].sort(([a], [b]) => a.localeCompare(b))),
    };
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(out, null, 2)}\n`);
    console.log(`docguard: baseline written (${byFile.size} file(s))`);
    process.exitCode = 0;
    return;
  }

  const declaredGates = new Set(GATES);
  const unknown = [...new Set(problems.map((p) => p.rule).filter((r) => !declaredGates.has(r)))];
  for (const rule of unknown) {
    over.push({ file: "GATES", msg: `${rule} is not declared in GATES; a gate the auditor cannot name cannot be reviewed` });
  }

  const pass = over.length === 0 && (!STRICT || warnings.length === 0);

  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({
      pass,
      files: files.length,
      problems,
      warnings,
      overBaseline: over,
      undeclaredGates: unknown,
      cuts: releases.cuts.map((c) => relative(ROOT, c)),
    }, null, 2)}\n`);
  } else {
    if (VERBOSE) {
      for (const p of problems) console.log(`  FAIL ${p.rule}:${p.line} [${p.file}] ${p.msg}`);
      for (const w of warnings) console.log(`  WARN ${w.rule}:${w.line} [${w.file}] ${w.msg}`);
      if (problems.length || warnings.length) console.log("");
    }
    for (const o of over) {
      console.log(o.msg ? `  ${o.file}: ${o.msg}` : `  ${o.file}: ${o.count} violation(s), baseline allows ${o.allowed}`);
    }
    console.log(
      pass
        ? `docguard: PASS (${files.length} file(s), ${warnings.length} warning(s))`
        : `docguard: FAIL (${problems.length} violation(s), ${warnings.length} warning(s))${STRICT ? " [strict: warnings count]" : ""}; detail: --verbose`,
    );
  }

  // Exit through `process.exitCode`, not `process.exit()`. When stdout is a pipe, a large JSON
  // payload is written asynchronously; an immediate exit truncates it at the pipe buffer (64 KB),
  // and the caller gets invalid JSON with no error. Setting the code lets Node flush first.
  process.exitCode = pass ? 0 : 1;
}

main();
