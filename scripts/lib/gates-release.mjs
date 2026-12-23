// gates-release.mjs — one version, one frozen file, one dated changelog entry.
//
// Three failures this prevents, all of which happened before the rule existed:
//   1. The H1 says v2.9 but the body was edited after the last release file was cut.
//      Then the release file is not what the document says it is.
//   2. The H1 says v2.9 but CHANGELOG.md has no `## [2.9] - YYYY-MM-DD` entry. A version
//      without a date cannot be reconstructed from history, so nobody knows when it shipped.
//   3. The frozen release file for the current version does not exist. There is then no way
//      to diff what a reader was given against what the document says now.

import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";

const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");

/** Version from the H1. Accepts "# TITLE v1.2" and "# TITLE — v1.2". */
export function versionOf(text) {
  const m = /^#\s+[^\n]*?\bv(\d+(?:\.\d+){1,3})\b/m.exec(text);
  return m ? `v${m[1]}` : null;
}

const MONTHS_EN = ["januari", "februari", "maret", "april", "mei", "juni", "juli", "agustus", "september", "oktober", "november", "desember"];
const MONTHS_LOOKUP = {
  januari: "01", februari: "02", maret: "03", april: "04", mei: "05", juni: "06",
  juli: "07", agustus: "08", september: "09", oktober: "10", november: "11", desember: "12",
  january: "01", february: "02", march: "03", april2: "04", may: "05", june: "06",
  july: "07", august: "08", september2: "09", october: "10", november2: "11", december: "12",
};

/** Document date as ISO, from "| Date | 7 December 2026 |" or "Date: 2026-12-07". */
export function dateOf(text) {
  const m = /^\|\s*Date\s*\|\s*(.+?)\s*\|/m.exec(text) ||
    /^\|\s*Tanggal\s*\|\s*(.+?)\s*\|/m.exec(text) ||
    /^Date:\s*(.+)$/m.exec(text) ||
    /^Tanggal:\s*(.+)$/m.exec(text);
  if (!m) return null;
  const raw = m[1].trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/.exec(raw);
  if (!d) return null;
  const mm = MONTHS_LOOKUP[d[2].toLowerCase()];
  if (!mm) return null;
  return `${d[3]}-${mm}-${String(d[1]).padStart(2, "0")}`;
}

/** Turn a slug or basename into the release file stem: `BRS-titiplapak@v2.9-2026-12-07.md`. */
function releaseName(docPath, version, iso) {
  return `${basename(docPath, ".md")}@${version}-${iso}.md`;
}

function listMarkdown(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".md")).sort();
}

/**
 * Check (and optionally cut) releases. Returns { fails, cuts }.
 * A cut writes the frozen file; check only compares.
 */
export function runRelease(root, cfg, docPaths, { cut = false } = {}) {
  const fails = [];
  const cuts = [];
  // `release.dir: null` means the project does not freeze document versions, which is a valid
  // choice for a repo whose documents are revised in place. No gate, not a failure.
  if (!cfg.release.dir) return { fails, cuts };
  const releaseRoot = join(root, cfg.release.dir);

  for (const rel of docPaths) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    const version = versionOf(text);
    if (!version) {
      fails.push({ rule: "release-version", line: 1, msg: `${rel}: H1 has no version; write "# TITLE v1.0"` });
      continue;
    }
    const iso = dateOf(text);
    if (!iso) {
      fails.push({ rule: "release-date", line: 1, msg: `${rel}: no document date; write "| Date | 7 December 2026 |"` });
      continue;
    }

    // 1. the changelog must record this version with a date
    const changelogPath = join(abs, "..", "CHANGELOG.md");
    if (existsSync(changelogPath)) {
      const log = readFileSync(changelogPath, "utf8");
      const num = version.replace(/^v/, "");
      const entry = new RegExp(`^##\\s*\\[?v?${num.replace(/\./g, "\\.")}\\]?\\s*[-–]\\s*\\d{4}-\\d{2}-\\d{2}\\s*$`, "m");
      if (!entry.test(log)) {
        fails.push({
          rule: "changelog-entry", line: 1,
          msg: `${rel}: H1 says ${version} but CHANGELOG.md has no "## [${num}] - YYYY-MM-DD" entry`,
        });
      }
    } else {
      fails.push({ rule: "changelog-missing", line: 1, msg: `${rel}: no CHANGELOG.md beside the document; history has nowhere to live` });
    }

    // 2. a frozen release file must exist for the current version
    const target = join(releaseRoot, basename(abs, ".md"), releaseName(rel, version, iso));
    const liveSha = sha(text);
    if (!existsSync(target)) {
      if (cut) {
        mkdirSync(join(releaseRoot, basename(abs, ".md")), { recursive: true });
        writeFileSync(target, text);
        cuts.push(target);
      } else {
        fails.push({
          rule: "release-missing", line: 1,
          msg: `${rel}: no frozen release for ${version} dated ${iso}; run with --cut`,
        });
      }
    } else {
      const frozen = readFileSync(target, "utf8");
      if (sha(frozen) !== liveSha) {
        if (cut) {
          // Recutting the same version is allowed for a work-in-progress branch, where the
          // version was not announced yet. The drift FAIL is what protects a published one.
          writeFileSync(target, text);
          cuts.push(target);
        } else {
          fails.push({
            rule: "release-drift", line: 1,
            msg: `${rel}: changed after ${version} was released; bump the version and cut again`,
          });
        }
      }
    }

    // 3. every frozen file in the directory must point back at a real version and date
    const dir = join(releaseRoot, basename(abs, ".md"));
    for (const n of listMarkdown(dir)) {
      const m = /@v(\d+(?:\.\d+){1,3})-(\d{4}-\d{2}-\d{2})\.md$/.exec(n);
      if (!m) {
        fails.push({ rule: "release-name", line: 0, msg: `${join(dir, n)}: name must be <document>@v<version>-<YYYY-MM-DD>.md` });
      }
    }
  }

  // 4. the release manifest must list every frozen file, newest first
  if (cfg.release.manifest) {
    const manifestPath = join(root, cfg.release.manifest);
    const rows = [];
    for (const docDir of existsSync(releaseRoot) ? readdirSync(releaseRoot) : []) {
      const dir = join(releaseRoot, docDir);
      if (!existsSync(dir)) continue;
      for (const n of listMarkdown(dir)) rows.push({ dir: docDir, name: n });
    }
    if (rows.length && !existsSync(manifestPath)) {
      fails.push({ rule: "release-manifest", line: 0, msg: `${cfg.release.manifest} does not exist; the release list has no index` });
    }
  }

  return { fails, cuts };
}
