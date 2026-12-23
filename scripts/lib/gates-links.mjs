// gates-links.mjs — references must be clickable and must not rot.
//
// Two kinds of reference break silently:
//   1. a document path written as plain text (`docs/srs/SRS.md`) instead of a markdown link.
//      It looks like a reference but cannot be clicked, and it goes stale when the file moves.
//   2. a markdown link whose target does not exist, or whose `#anchor` names a heading that is
//      not in the target. Both render as a link that leads nowhere.
//
// The check runs on the same resolved file list as the shape gates, so a link between two
// governed documents is verified against the file that will actually be published.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, basename } from "node:path";

const PATHLIKE = /(?:^|[\s(])`?(docs\/[\w./@-]+\.md)`?/g;

/**
 * Heading anchor exactly as GitHub generates it (github-slugger):
 * lowercase, drop punctuation, keep `-` and `_`, turn every space into one hyphen, and append
 * `-1`, `-2` to repeated headings. `\s+` collapsing is wrong here: "token - event" becomes
 * `token---event` on GitHub, and a collapsed slug reports a working link as dead.
 */
function baseAnchor(heading) {
  return heading
    .replace(/^#+\s+/, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

function headingsOf(text) {
  const out = new Set();
  const seen = new Map();
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { fence = !fence; continue; }
    if (fence || !/^#{1,6}\s+/.test(line)) continue;
    const base = baseAnchor(line);
    const n = seen.get(base) || 0;
    seen.set(base, n + 1);
    out.add(n === 0 ? base : `${base}-${n}`);
  }
  return out;
}

export function lintLinks(root, files, { checkDeadLinks = true } = {}) {
  const fails = [];
  const fileSet = new Set(files);
  const anchorCache = new Map();
  const anchors = (abs) => {
    if (!anchorCache.has(abs)) anchorCache.set(abs, headingsOf(readFileSync(abs, "utf8")));
    return anchorCache.get(abs);
  };

  for (const rel of files) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, "utf8");
    const lines = text.split("\n");
    let inFence = false;

    lines.forEach((line, i) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return;
      }
      if (inFence) return;

      // A governed path written as plain text is a reference the reader cannot follow.
      for (const m of line.matchAll(PATHLIKE)) {
        const target = m[1];
        if (!fileSet.has(target)) continue;
        // Ignore the path when it already sits inside a markdown link target.
        const idx = m.index + m[0].indexOf(target);
        const before = line.slice(Math.max(0, idx - 3), idx);
        if (before.includes("](")) continue;
        fails.push({
          rule: "links", line: i + 1,
          msg: `${target} written as plain text; use [name](../${relative(dirname(rel), target)})`,
        });
      }

      if (!checkDeadLinks) return;

      // Markdown links and images with a relative target.
      for (const m of line.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const rawTarget = m[2];
        if (/^(?:https?:|mailto:|tel:|#)/.test(rawTarget)) {
          // a bare "#anchor" points inside this document
          if (rawTarget.startsWith("#")) {
            const want = rawTarget.slice(1).toLowerCase();
            if (want && !anchors(abs).has(want)) {
              fails.push({ rule: "anchor", line: i + 1, msg: `#${want} is not a heading in this document` });
            }
          }
          continue;
        }
        const [pathPart, anchorPart] = rawTarget.split("#");
        const targetAbs = resolve(dirname(abs), decodeURI(pathPart));
        if (!existsSync(targetAbs)) {
          fails.push({ rule: "dead-link", line: i + 1, msg: `${rawTarget} does not exist (resolved to ${relative(root, targetAbs)})` });
          continue;
        }
        if (anchorPart && targetAbs.endsWith(".md")) {
          const want = anchorPart.toLowerCase();
          if (!anchors(targetAbs).has(want)) {
            fails.push({
              rule: "anchor", line: i + 1,
              msg: `${basename(targetAbs)}#${want} is not a heading in the target document`,
            });
          }
        }
      }
    });
  }

  return { fails };
}
