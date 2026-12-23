// gates-diagram.mjs — a diagram must render, not just exist.
//
// GitHub renders Mermaid in plain markdown. An ASCII box drawing does not render; it also
// cannot be edited without breaking the alignment of every following line. So a box drawing
// in a non-mermaid fence is a bug, and a mermaid block that mermaid itself rejects is a bug.
//
// The render check here is a structural subset of mermaid's parser: it catches the failures
// that actually happened (unquoted labels holding parentheses or colons, odd quotes, unbalanced
// brackets, subgraph without end, clock times inside a timeline). It does not check layout.

import { matchesAny, LIMITS } from "./config.mjs";

export const MERMAID_TYPES = [
  "sequenceDiagram", "flowchart", "graph", "stateDiagram-v2", "stateDiagram",
  "erDiagram", "classDiagram", "journey", "gantt", "mindmap", "timeline",
  "pie", "gitGraph", "quadrantChart", "requirementDiagram", "C4Context", "block-beta",
];

const BOX_CHARS = /[│┌└├┤┬┴┼─═║╔╚╗╝▲▼◄►]/g;
const BOX_THRESHOLD = 10;

export function lintDiagrams(file, text, cfg) {
  const lines = text.split("\n");
  const fails = [];
  const add = (rule, line, msg) => fails.push({ rule, line, msg });

  // --- box drawings must become mermaid -----------------------------------------------------
  {
    let cur = null;
    lines.forEach((l, i) => {
      if (/^\s*```/.test(l)) {
        if (cur === null) {
          cur = { lang: l.replace(/^\s*```/, "").trim(), start: i + 1, box: 0 };
          return;
        }
        if (cur.box >= BOX_THRESHOLD && cur.lang !== "mermaid") {
          add("diagram-ascii", cur.start, `${cur.box} box-drawing characters in a \`${cur.lang || "bare"}\` block; write it as \`\`\`mermaid`);
        }
        cur = null;
        return;
      }
      if (cur) cur.box += (l.match(BOX_CHARS) || []).length;
    });
  }

  // --- mermaid blocks must be parseable ------------------------------------------------------
  // Each diagram type has its own grammar, and checking all of them with flowchart rules produces
  // false alarms: `end` inside a sequenceDiagram closes an `alt`, and `{` in
  // `users ||--o{ listings` is a cardinality, not an unclosed label. So the check is chosen per
  // type. This stays a subset of Mermaid's parser on purpose: it catches the failures that
  // actually happen, and `reference/migration.md` says to run the real parser once per migration.
  {
    let inMermaid = false;
    let start = 0;
    let buf = [];

    const quoteParity = (all) => {
      for (const [t, k] of all) {
        if ((t.match(/"/g) || []).length % 2 === 1) {
          add("mermaid-valid", start + k, "odd number of quotes; close the quote on the same line");
        }
      }
    };

    const rows = () => buf
      .map((b, k) => [b.trim(), k])
      .filter(([t]) => t !== "" && !t.startsWith("%%"));

    const bracketBalance = ([t, k]) => {
      const outside = t.replace(/"[^"]*"/g, "");
      let depth = 0;
      for (const ch of outside) {
        if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth--;
      }
      if (depth !== 0) add("mermaid-valid", start + k, "unbalanced square or curly bracket");
    };

    const checkFlow = (all) => {
      let subgraph = 0;
      let ends = 0;
      for (const [t, k] of all) {
        if (/^subgraph\b/.test(t)) subgraph++;
        if (t === "end") ends++;
        bracketBalance([t, k]);
        // An unquoted label holding a structural character is read as syntax, not text.
        // `[(...)]` (cylinder) and `[[...]]` (subroutine) are valid unquoted and skipped.
        const outside = t.replace(/"[^"]*"/g, "");
        const labelRe = /[A-Za-z0-9_][\[\{](?![\[(])([^"\]\}]*)[\]\}]/g;
        for (const m of outside.matchAll(labelRe)) {
          if (/[():]/.test(m[1])) {
            add("mermaid-valid", start + k, `unquoted node label holds a structural character; write "${m[1].replace(/"/g, "'")}" in quotes`);
            break;
          }
        }
      }
      if (subgraph !== ends) {
        add("mermaid-valid", start, `${subgraph} \`subgraph\` keyword(s) do not match ${ends} \`end\``);
      }
    };

    const checkSequence = (all) => {
      const OPENERS = /^(alt|opt|loop|par|critical|rect|box|break)\b/;
      let opened = 0;
      let ends = 0;
      for (const [t] of all) {
        if (OPENERS.test(t)) opened++;
        if (t === "end") ends++;
      }
      if (opened !== ends) {
        add("mermaid-valid", start, `sequenceDiagram opens ${opened} block(s) but closes ${ends} with \`end\``);
      }
    };

    const checkEr = (all) => {
      const REL = /^[A-Za-z_][\w]*\s+[|}][|o][-.]+[|o][|{]\s+[A-Za-z_][\w]*\s*:/;
      for (const [t, k] of all) {
        if (/^(erDiagram|direction)\b/.test(t)) continue;
        if (/^\}/.test(t)) continue;
        if (!REL.test(t)) {
          add("mermaid-valid", start + k, `unrecognised erDiagram line; write \`users ||--o{ listings : "owns"\``);
        }
      }
    };

    const checkBraces = (all) => {
      let depth = 0;
      for (const [t, k] of all) {
        for (const ch of t.replace(/"[^"]*"/g, "")) {
          if (ch === "{") depth++;
          else if (ch === "}") depth--;
          if (depth < 0) {
            add("mermaid-valid", start + k, "closing brace with no opening brace");
            return;
          }
        }
      }
      if (depth !== 0) add("mermaid-valid", start, `${depth} \`{\` block(s) not closed with \`}\``);
    };

    const checkTimeline = (all) => {
      for (const [t, k] of all) {
        if (/\d{1,2}:\d{2}/.test(t)) {
          add("mermaid-valid", start + k, "clock time uses a colon inside a timeline; write 00.00 because `:` splits the columns");
        }
      }
    };

    const flush = () => {
      const first = buf.find((b) => b.trim() !== "");
      const type = first ? first.trim().split(/\s+/)[0] : "";
      if (type && !MERMAID_TYPES.includes(type)) {
        add("mermaid-valid", start, `diagram type "${type}" is not rendered by GitHub; use ${MERMAID_TYPES.slice(0, 6).join(", ")}`);
        return;
      }
      const all = rows();
      quoteParity(all);
      if (type === "timeline") checkTimeline(all);
      else if (type === "erDiagram") checkEr(all);
      else if (type === "sequenceDiagram") checkSequence(all);
      else if (type === "stateDiagram-v2" || type === "stateDiagram" || type === "classDiagram") checkBraces(all);
      else checkFlow(all);
    };

    lines.forEach((l, i) => {
      if (/^\s*```mermaid\s*$/.test(l)) {
        inMermaid = true;
        start = i + 2;
        buf = [];
        return;
      }
      if (inMermaid && /^\s*```\s*$/.test(l)) {
        inMermaid = false;
        if (buf.length) flush();
        buf = [];
        return;
      }
      if (inMermaid) buf.push(l);
    });
  }

  // --- documents that describe a flow must contain at least one diagram ---------------------
  if (matchesAny(file, cfg.mermaid.required)) {
    const has = lines.some((l) => /^\s*```mermaid\s*$/.test(l));
    if (!has) {
      add("diagram-required", 1, "this document describes a flow but has no ```mermaid block; a reader has to rebuild the order themselves");
    }
  }

  // --- a section that narrates a flow must draw it -------------------------------------------
  // "Alur pembayaran" whose steps live only as prose makes every reader, and every agent editing
  // that section, rebuild the order in their head. Two triggers: the heading names a flow
  // (explicit intent, preset `flowWords`), or the body narrates steps (`stepMarkers`, counted
  // up to `LIMITS.flowMarkers`) under an innocent heading. A section that already holds a
  // mermaid block passes; the section scope is the next heading of the same or higher level.
  if (!matchesAny(file, cfg.ruleDocs)) {
    const flowRe = new RegExp(`\\b(?:${cfg.preset.flowWords})\\b`, "i");
    const stepRe = new RegExp(`\\b(?:${cfg.preset.stepMarkers})\\b`, "gi");

    const heads = [];
    let inFence = false;
    lines.forEach((l, i) => {
      if (/^\s*```/.test(l)) { inFence = !inFence; return; }
      if (inFence) return;
      const m = /^(#{2,4}) \S/.exec(l);
      if (m) heads.push({ line: i, level: m[1].length });
    });

    for (let k = 0; k < heads.length; k++) {
      const h = heads[k];
      let end = lines.length;
      for (let j = k + 1; j < heads.length; j++) {
        if (heads[j].level <= h.level) { end = heads[j].line; break; }
      }
      let has = false;
      for (let j = h.line + 1; j < end; j++) {
        if (/^\s*```mermaid\s*$/.test(lines[j])) { has = true; break; }
      }
      if (has) continue;
      const headText = lines[h.line].replace(/^#+\s*/, "");
      if (flowRe.test(headText)) {
        add("diagram-flow", h.line + 1, `section is named like a flow but draws nothing; write a \`\`\`mermaid block so the order is visible without reading the prose`);
        continue;
      }
      let markers = 0;
      let inBodyFence = false;
      for (let j = h.line + 1; j < end; j++) {
        if (/^\s*```/.test(lines[j])) { inBodyFence = !inBodyFence; continue; }
        if (inBodyFence) continue;
        markers += (lines[j].match(stepRe) || []).length;
        if (markers >= LIMITS.flowMarkers) break;
      }
      if (markers >= LIMITS.flowMarkers) {
        add("diagram-flow", h.line + 1, `${markers} step-sequence markers ("${cfg.preset.stepMarkers.split("|")[0]}", ...) and no diagram; the order exists only in prose, draw it as mermaid (limit ${LIMITS.flowMarkers})`);
      }
    }
  }

  // --- every long section carries its own diagram --------------------------------------------
  // "At least one diagram" is a gate a 5,000-line specification satisfies with two pictures at
  // the very top and bottom. A reader who jumps straight to section 10, or an agent editing only
  // that section, sees no diagram at all and invents the order of steps. The distance rule
  // measures the section, not the document: a span longer than one screen has to explain itself
  // with one picture inside it.
  //
  // The default threshold is 250 lines. It comes from the healthiest large document in the
  // project this gate was extracted from: 43 diagrams, longest run without one 120 lines.
  if (matchesAny(file, cfg.mermaid.required) && cfg.mermaid.sectionMaxLines !== null) {
    const limit = cfg.mermaid.sectionMaxLines || 250;
    const isMermaidFence = (l) => /^\s*```mermaid\s*$/.test(l);

    const heads = [];
    let inFence = false;
    lines.forEach((l, i) => {
      if (/^\s*```/.test(l)) { inFence = !inFence; return; }
      if (inFence) return;
      const m = /^(#{2,4}) \S/.exec(l);
      if (m) heads.push({ line: i, level: m[1].length });
    });

    for (let k = 0; k < heads.length; k++) {
      const h = heads[k];
      let end = lines.length;
      for (let j = k + 1; j < heads.length; j++) {
        if (heads[j].level <= h.level) { end = heads[j].line; break; }
      }
      const span = end - h.line;
      if (span <= limit) continue;
      let has = false;
      for (let j = h.line + 1; j < end; j++) if (isMermaidFence(lines[j])) { has = true; break; }
      if (!has) {
        add("diagram-section", h.line + 1, `section is ${span} lines with no diagram; a section this long needs one mermaid block so its flow is readable without the whole prose (limit ${limit})`);
      }
    }
  }

  return { fails };
}

