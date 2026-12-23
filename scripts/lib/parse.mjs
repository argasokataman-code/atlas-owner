// parse.mjs — primitives shared by every gate: fences, table cells, sentences, words.
//
// Kept separate from the gates so the same, tested definition of "one sentence" is used by
// every rule. Two gates that disagree about where a sentence ends produce contradictory FAILs,
// and the author cannot satisfy both.

/** Mark lines that live inside a fenced code block (fence lines themselves are masked). */
export function fencedMask(lines) {
  const mask = new Array(lines.length).fill(false);
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*```/.test(lines[i])) {
      mask[i] = true;
      fence = !fence;
      continue;
    }
    mask[i] = fence;
  }
  return mask;
}

export const isTableRow = (l) => /^\s*\|/.test(l);
export const isTableSep = (l) => /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(l) && l.includes("-");
export const isHeading = (l) => /^#{1,6}\s+\S/.test(l);

/**
 * List items with only the text that belongs to the item itself.
 *
 * `proseUnits` is not enough here: it starts a new unit at the first line of an item but does
 * not reliably attach the continuation lines, so one 14-sentence item reads as fragments and
 * never trips a limit. This walks the block: a marker at some indent, continuation lines that
 * are deeper than it, and child items excluded from the parent so each level is measured alone.
 *
 * Child items are measured in their own iteration. Do not merge them into the parent: a parent
 * with nine children would otherwise look like one 20-sentence item.
 */
export function listBlocks(lines, mask) {
  const MARKER = /^(\s*)(?:[-*+]|\d+\.)\s+/;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) continue;
    const m = MARKER.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    const own = [lines[i].replace(MARKER, "").trim()];
    // Continuation of a child uses the child's content indent (marker indent + 2). A line at
    // the parent's marker indent therefore still belongs to the parent, not to the last child
    // above it.
    let childContentIndent = null;
    for (let j = i + 1; j < lines.length; j++) {
      const raw = lines[j];
      if (mask[j] || raw.trim() === "" || /^\s*#/.test(raw)) break;
      const ind = raw.length - raw.trimStart().length;
      if (MARKER.test(raw)) {
        if (ind > indent) {
          childContentIndent = ind + 2;
          continue;
        }
        break;
      }
      if (ind <= indent) break;
      if (childContentIndent !== null) continue;
      own.push(raw.trim());
    }
    out.push({ start: i + 1, text: own.join(" ") });
  }
  return out;
}

/**
 * Group prose lines into the units a reader experiences as one block: one list item = one
 * unit, a paragraph = one unit, a quote = one unit.
 *
 * Why not per line: documents wrap at ~100 characters, so one valid sentence can span three
 * lines. Counting per line makes a 60-word sentence look short, and a 40-character line
 * holding two sentences look normal.
 */
export function proseUnits(lines, mask) {
  const units = [];
  let cur = null;
  const flush = () => {
    if (cur && cur.parts.length) units.push({ start: cur.start, text: cur.parts.join(" "), quote: cur.quote });
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    if (mask[i]) {
      flush();
      continue;
    }
    const raw = lines[i];
    if (raw.trim() === "" || isTableRow(raw) || isHeading(raw) || /^\s*<!--/.test(raw)) {
      flush();
      continue;
    }
    const quote = /^\s*>/.test(raw);
    const body = raw.replace(/^\s*>\s?/, "");
    const bullet = /^\s*(?:[-*+]|\d+\.)\s+/.test(body);
    if (!cur || bullet) {
      flush();
      cur = { start: i + 1, parts: [body.trim()], quote };
      continue;
    }
    if (quote !== cur.quote) {
      flush();
      cur = { start: i + 1, parts: [body.trim()], quote };
      continue;
    }
    cur.parts.push(body.trim());
  }
  flush();
  return units;
}

/**
 * Split text into sentences. A period that belongs to an abbreviation, an identifier, or a
 * version number does not end a sentence; treating it as one produces "sentences" that start
 * mid-name, and the author is pushed to delete legitimate abbreviations.
 */
export function sentencesOf(text, guard) {
  const parts = [];
  let buf = "";
  for (const token of text.split(/(?<=[.!?])\s+/)) {
    const candidate = (buf ? `${buf} ` : "") + token;
    if (buf && guard.test(buf.trim())) {
      buf = candidate;
      continue;
    }
    if (buf) parts.push(buf);
    buf = token;
  }
  if (buf) parts.push(buf);
  return parts.map((s) => s.trim()).filter(Boolean);
}

/** A sentence ends with terminal punctuation. An enumeration ("`a`, `b`, `c`") does not. */
export function isSentence(s) {
  return /[.!?]$/.test(s.replace(/[*_`)"'\]>]+$/, ""));
}

/** Word count without markdown noise. Inline code counts as one word. */
export function wordCount(s) {
  const clean = s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`[^`]*`/g, "KODE")
    .replace(/[*_~]/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "" ? 0 : clean.split(" ").length;
}

/**
 * Split a table row into cells. An escaped pipe and a pipe inside inline code do not split.
 */
export function cells(row) {
  const out = [];
  let cur = "";
  let tick = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === "`") tick = !tick;
    if (ch === "\\" && row[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "|" && !tick) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  if (out.length && out[0].trim() === "") out.shift();
  if (out.length && out[out.length - 1].trim() === "") out.pop();
  return out.map((c) => c.trim());
}

/**
 * Heading number as a comparable key. Covers "7.10", "4.5c", "4.5e-1", and "3b".
 * Comparing parsed floats loses the letter and sub-number: "4.5e" and "4.5d" both become 5.
 */
export function headingKey(line) {
  // Accepted: "7. TITLE", "7.1 TITLE", "7.10.1 TITLE", "4.5c TITLE", "4.5e-1 TITLE",
  // "7.A TITLE". A letter may follow a dot as well as a digit, because note-style sections
  // ("7.A", "7.B") are numbered too and rejecting them pushes authors to unnumbered headings.
  const m = /^(#{2,6})\s+(\d+(?:\.\d+)*)((?:\.)?[A-Za-z])?(-\d+)?\.?\s+\S/.exec(line);
  if (!m) return null;
  const num = m[2];
  const letter = (m[3] || "").replace(".", "").toLowerCase();
  const sub = m[4] ? Number(m[4].slice(1)) : 0;
  // A bare integer h2 ("## 7. TITLE") is still numbered; a heading with no number is not.
  if (!letter && !sub && !num.includes(".") && !/^#{2,6}\s+\d+\.\s/.test(line)) return null;
  return { level: m[1].length, num, letter, sub, key: num + letter + (sub ? `-${sub}` : "") };
}

/** Compare two heading keys in reading order. */
export function compareHeading(a, b) {
  const an = a.num.split(".").map(Number);
  const bn = b.num.split(".").map(Number);
  for (let i = 0; i < Math.max(an.length, bn.length); i++) {
    const x = an[i] ?? -1;
    const y = bn[i] ?? -1;
    if (x !== y) return x - y;
  }
  if (a.letter !== b.letter) return a.letter < b.letter ? -1 : 1;
  return a.sub - b.sub;
}
