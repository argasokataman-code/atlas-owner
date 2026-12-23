// gates-shape.mjs — every rule about the SHAPE of a document: fences, headings, tables,
// sentences, paragraphs, identity, and the AI-writing tells that make prose unreadable.
//
// Each gate answers one question a reader would ask: "is this table renderable?", "is this
// sentence 70 words?", "is this document signed?" A gate that cannot fail is decoration, so
// every check here reports a rule id and a line number.
//
// The rules are language-neutral. Words come from `cfg.preset` (see config.mjs), so the same
// engine polices an English SRS and an Indonesian BRS without forking the code.

import {
  fencedMask, isTableRow, isTableSep, isHeading, proseUnits, listBlocks, sentencesOf,
  isSentence, wordCount, cells, headingKey, compareHeading,
} from "./parse.mjs";
import { LIMITS, matchesAny, sentenceGuard } from "./config.mjs";

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Split a table row while honouring escaped pipes and pipes inside inline code. */
export function lintShape(file, text, cfg) {
  const lines = text.split("\n");
  const mask = fencedMask(lines);
  const fails = [];
  const warns = [];
  const add = (rule, line, msg) => fails.push({ rule, line, msg });
  const warn = (rule, line, msg) => warns.push({ rule, line, msg });

  const guard = sentenceGuard(cfg);
  const isRuleDoc = matchesAny(file, cfg.ruleDocs);
  // Documents that quote forbidden patterns as examples are exempt from style gates but not
  // from structural gates: a table still has to be a table.
  const styleExempt = isRuleDoc;

  // --- fenced code blocks must be balanced -------------------------------------------------
  {
    const fences = lines.filter((l) => /^\s*```/.test(l)).length;
    if (fences % 2 !== 0) {
      add("fence-balance", 1, `${fences} fence markers (odd number); one fence is never closed`);
    }
  }

  // --- every fence declares its language ----------------------------------------------------
  // A bare fence is not syntax highlighted, and the reader cannot tell whether it is a shell
  // command, JSON, or SQL. Rule documents are exempt: their blocks quote examples, including
  // examples of what not to write.
  if (!isRuleDoc) {
    let inFence = false;
    lines.forEach((l, i) => {
      if (!/^\s*```/.test(l)) return;
      if (!inFence) {
        const lang = l.replace(/^\s*```/, "").trim();
        if (lang === "") {
          add("fence-lang", i + 1, "fenced block without a language; write ```text, ```bash, ```json, or ```mermaid");
        }
        inFence = true;
      } else {
        inFence = false;
      }
    });
  }

  // --- exactly one H1 ----------------------------------------------------------------------
  {
    const h1 = lines.filter((l) => /^#\s+\S/.test(l));
    if (h1.length === 0) add("h1", 1, "no level-1 heading; every document needs exactly one title");
    if (h1.length > 1) add("h1", lines.findIndex((l) => /^#\s+\S/.test(l)) + 1, `${h1.length} level-1 headings; keep one`);
  }

  // --- heading levels must not skip --------------------------------------------------------
  {
    let prev = 0;
    lines.forEach((l, i) => {
      if (mask[i] || !isHeading(l)) return;
      const level = l.match(/^#+/)[0].length;
      if (prev && level > prev + 1) {
        add("heading-level", i + 1, `h${prev} jumps to h${level}; a missing parent level breaks the rendered outline`);
      }
      prev = level;
    });
  }

  // --- headings are numbered, unique, and ascending among siblings -------------------------
  // "Sibling" means the nearest earlier heading at the same level. Comparing only against the
  // parent misses the case that actually happens: 7.8 followed by 7.5 under the same parent.
  {
    const lastAtLevel = new Map();
    const seen = new Map();
    lines.forEach((l, i) => {
      if (mask[i] || !isHeading(l)) return;
      const level = l.match(/^#+/)[0].length;
      if (level === 1) return;
      const key = headingKey(l);
      if (!key) {
        add("heading-numbered", i + 1, `h${level} heading without a number; write "## 3. TITLE" so sections can be cited`);
        return;
      }
      if (seen.has(key.key)) {
        add("heading-dup", i + 1, `section number ${key.key} already used at line ${seen.get(key.key)}`);
      } else {
        seen.set(key.key, i + 1);
      }
      const prev = lastAtLevel.get(level);
      if (prev && compareHeading(key, prev) <= 0) {
        add("heading-order", i + 1, `section ${key.key} comes after sibling ${prev.key}; numbers must ascend`);
      }
      lastAtLevel.set(level, key);
      // A heading opens a new subtree, so deeper levels have no sibling yet.
      for (const k of [...lastAtLevel.keys()]) if (k > level) lastAtLevel.delete(k);
    });
  }

  // --- tables: no blank rows inside, consistent columns, bounded cells ---------------------
  {
    let inTable = false;
    let blanks = 0;
    let blanksAt = 0;
    let headerCols = null;
    lines.forEach((l, i) => {
      if (mask[i]) return;
      if (isTableRow(l)) {
        const startsNew = isTableSep(l) || (i + 1 < lines.length && isTableSep(lines[i + 1]) && cells(l).length > 1);
        if (blanks > 0 && inTable && !startsNew) {
          add("table-blank", blanksAt, `table interrupted by ${blanks} blank line(s); an empty row splits one table into two`);
        }
        blanks = 0;
        inTable = true;
        if (isTableSep(l)) return;
        if (l.length > LIMITS.row) {
          add("row-long", i + 1, `table row is ${l.length} characters (limit ${LIMITS.row})`);
        }
        const cs = cells(l);
        if (headerCols === null) {
          headerCols = cs.length;
        } else if (cs.length !== headerCols) {
          add("table-cols", i + 1, `row has ${cs.length} cells but the header has ${headerCols}; the row shifts columns when rendered`);
        }
        cs.forEach((c, k) => {
          if (c === "") add("empty-cell", i + 1, `cell ${k + 1} is empty; write "-" or "n/a", an empty cell hides that the answer is missing`);
          if (c.length > LIMITS.cell) {
            add("cell-long", i + 1, `cell ${k + 1} is ${c.length} characters (limit ${LIMITS.cell}); move detail to prose`);
          }
        });
        return;
      }
      if (l.trim() === "") {
        if (inTable) {
          blanks++;
          if (blanks === 1) blanksAt = i + 1;
        }
        return;
      }
      inTable = false;
      headerCols = null;
      blanks = 0;
    });
  }

  // --- no single giant prose line (WARN) ---------------------------------------------------
  lines.forEach((l, i) => {
    if (mask[i] || isTableRow(l) || !isProseOf(l)) return;
    if (l.length > LIMITS.prose) {
      warn("prose-long", i + 1, `prose line is ${l.length} characters (soft limit ${LIMITS.prose}); wrap at ${LIMITS.lineBreak}`);
    }
  });

  // --- a closed set hidden inside prose (WARN) ----------------------------------------------
  // Six metric names padded into a paragraph are unreadable and unscannable: the reader cannot
  // tell the set from the sentence around it. A list is the shape that says "closed set".
  lines.forEach((l, i) => {
    if (mask[i] || isTableRow(l) || !isProseOf(l)) return;
    if (/^\s*(?:[-*+]|\d+\.)\s/.test(l)) return; // a list line is already a list
    let run = 0;
    let best = 0;
    for (const seg of l.split(",")) {
      const t = seg.trim();
      // A trailing period belongs to the sentence, not to the item: "a, b, c." is three items.
      const ok = t !== "" && t.length <= 60 && wordCount(t) <= 6;
      run = ok ? run + 1 : 0;
      if (run > best) best = run;
    }
    if (best >= LIMITS.listRun) {
      warn("prose-list", i + 1, `${best} short comma-separated items in one line; a closed set of ${LIMITS.listRun} or more belongs in a list`);
    }
  });

  // --- one unordered marker per document -----------------------------------------------------
  {
    let marker = null;
    lines.forEach((l, i) => {
      if (mask[i]) return;
      const m = /^(\s*)([-*+])\s+\S/.exec(l);
      if (!m) return;
      if (marker === null) marker = m[2];
      else if (m[2] !== marker) {
        add("list-marker", i + 1, `list marker "${m[2]}" differs from "${marker}" used earlier; pick one unordered marker for the document`);
      }
    });
  }

  // --- typography: no em dash or en dash in prose ------------------------------------------
  if (!styleExempt) {
    lines.forEach((l, i) => {
      if (mask[i]) return;
      const s = l.replace(/`[^`]*`/g, "");
      if (/[\u2014\u2013]/.test(s)) {
        add("dash", i + 1, "em dash or en dash in prose; use a period, comma, colon, or parentheses");
      }
    });
  }

  // --- no first-person pronouns ------------------------------------------------------------
  if (!styleExempt) {
    const re = new RegExp(cfg.preset.firstPerson, "gi");
    lines.forEach((l, i) => {
      if (mask[i] || isTableRow(l)) return;
      if (re.test(l.replace(/`[^`]*`/g, ""))) {
        add("first-person", i + 1, `first-person pronoun matched /${cfg.preset.firstPerson}/; name the subject instead`);
      }
    });
  }

  // --- filler phrases ----------------------------------------------------------------------
  if (!styleExempt) {
    const phrases = cfg.preset.slop.map(escapeRe);
    if (phrases.length) {
      const re = new RegExp(phrases.join("|"), "i");
      lines.forEach((l, i) => {
        if (mask[i] || isTableRow(l)) return;
        const m = re.exec(l);
        if (m) add("slop", i + 1, `filler phrase "${m[0]}"; delete it or state the fact`);
      });
    }
  }

  // --- stacked hedges, delayed openers, summarizing closers --------------------------------
  // These survive a plain filler list because each one is a sentence shape, not a phrase.
  if (!styleExempt) {
    const hedge = new RegExp(cfg.preset.hedge, "gi");
    const opener = new RegExp(cfg.preset.opener, "i");
    const closer = new RegExp(cfg.preset.closer, "i");
    lines.forEach((l, i) => {
      if (mask[i]) return;
      const body = l.replace(/^\s*(?:[-*+]|\d+\.|>)\s+/, "").trim();
      if (body === "") return;
      if ((body.match(hedge) || []).length >= 2) {
        add("hedge-stack", i + 1, "two hedges in one sentence; keep one or delete both");
      }
      if (opener.test(body)) add("delayed-opener", i + 1, "opener delays the point; start with the subject");
      if (closer.test(body)) add("summary-closer", i + 1, "closing sentence restates what was just said; delete it or add the next decision");
    });
  }

  // --- abbreviations are expanded somewhere ------------------------------------------------
  if (!styleExempt) {
    const table = new Set();
    const used = new Map();
    lines.forEach((l, i) => {
      if (mask[i]) return;
      for (const [ab, exp] of Object.entries(cfg.preset.abbrev)) {
        const re = new RegExp(`\\b${ab}\\b`);
        if (!re.test(l)) continue;
        if (!used.has(ab)) used.set(ab, i + 1);
        // A definition is either "AB (Expansion)" or a table row holding both tokens.
        if (new RegExp(`\\b${ab}\\s*\\(`).test(l)) table.add(ab);
        if (isTableRow(l) && l.includes(exp)) table.add(ab);
      }
    });
    for (const [ab, line] of used) {
      if (!table.has(ab)) {
        add("abbrev-undefined", line, `"${ab}" is never expanded; write "${ab} (${cfg.preset.abbrev[ab]})" on first use or add it to a glossary table`);
      }
    }
  }

  // --- document identity -------------------------------------------------------------------
  const head = lines.slice(0, 40).join("\n");
  // Field lookup takes the logical name ("date") and reads the project's own label for it
  // ("Tanggal"). A gate that hardcodes English would reject a correct Indonesian document.
  const fieldValue = (logical) => {
    const name = cfg.header.keys[logical] || logical;
    const m = new RegExp(`^\\|\\s*${escapeRe(name)}\\s*\\|([^|]*)\\|`, "m").exec(head) ||
      new RegExp(`^>?\\s*${escapeRe(name)}\\s*:\\s*(.+)$`, "m").exec(head);
    return m ? m[1].trim() : null;
  };
  const isChainDoc = !isRuleDoc;
  if (isChainDoc) {
    for (const key of cfg.header.required) {
      if (fieldValue(key) === null) {
        add("header-required", 1, `header field "${key}" is missing; a document without it cannot be traced`);
      }
    }
    // A classified document needs its banner. The banner text defaults to the classification
    // value, so a project sets the classification once and both gates follow.
    const banner = cfg.header.classificationBanner || cfg.header.classification;
    if (banner && !new RegExp(`^>\\s*\\*\\*${escapeRe(banner)}\\.\\*\\*`, "m").test(head)) {
      add("secret-banner", 1, `classification banner "> **${banner}.**" is missing from the head`);
    }
    if (cfg.header.author && fieldValue("author") !== cfg.header.author) {
      add("author", 1, `Author must be "${cfg.header.author}" (found ${fieldValue("author") === null ? "nothing" : `"${fieldValue("author")}"`})`);
    }
    if (cfg.header.classification && fieldValue("classification") !== cfg.header.classification) {
      add("classification", 1, `Classification must be "${cfg.header.classification}"`);
    }
    const status = fieldValue("status");
    if (status !== null) {
      // A status may carry a qualifier: "Draft for review", "Review (legal)". The allowed value
      // is the first word, so the gate does not force a project to shorten a status that is
      // already clear to its readers.
      const first = status.split(/[\s.,;:()\[\]]/)[0].trim();
      const allowed = cfg.header.statusValues;
      const match = allowed.find((v) => v.toLowerCase() === first.toLowerCase());
      if (!match) {
        add("status-value", 1, `Status "${first}" is not one of ${allowed.join(" | ")}`);
      }
    }
    // Owner must be a role, not a person: a person leaves and the document loses its owner.
    // A name is detected by shape, not by a blocklist: two or three capitalized words with no
    // role noun anywhere in them. Role nouns are words like Owner, Lead, Team, Manager.
    // When the project uses one field for both owner and author, a named person is the point:
    // the document belongs to that person. The role requirement only applies when the project
    // distinguishes an owner from an author.
    const ownerIsAuthor = cfg.header.keys.owner && cfg.header.keys.owner === cfg.header.keys.author;
    const owner = ownerIsAuthor ? null : fieldValue("owner");
    if (owner !== null) {
      const ROLE_NOUN = new RegExp(`\\b(?:${cfg.preset.roleNoun})\\b`, "i");
      const nameShape = /^(?:[A-Z][\p{L}'-]+\s+){1,2}[A-Z][\p{L}'-]+$/u.test(owner.trim());
      if (nameShape && !ROLE_NOUN.test(owner)) {
        add("owner-role", 1, `Owner "${owner}" is a person; a role keeps the document owned after people change`);
      }
    }
  }

  // --- no leftover work markers ------------------------------------------------------------
  lines.forEach((l, i) => {
    if (mask[i]) return;
    if (/\b(TODO|FIXME|TBD|XXX)\b/.test(l)) {
      add("todo-marker", i + 1, "work marker left in the document; finish the thought or move it to the task tracker");
    }
  });

  // --- do not cite another document by line number -----------------------------------------
  // Line numbers move on every edit. A reference to `docs/x.md:123` is wrong within one commit.
  lines.forEach((l, i) => {
    if (mask[i]) return;
    if (/(?:^|[\s(])[\w./-]+\.md:\d+/.test(l)) {
      add("doc-line-ref", i + 1, "reference to a line number in another document; cite the section anchor instead");
    }
  });

  // --- a roadmap section is a table, not a code block --------------------------------------
  // A roadmap in a code block is frozen text: dates do not sort, status does not update, and
  // the table cannot be filtered. The section is detected by its heading, so the rule does not
  // depend on the project using one particular section number. Fence lines are masked, so the
  // structure is tracked here instead of read from the mask.
  {
    const headingRe = new RegExp(`^##\\s+\\d+\\.?\\s+.*\\b(?:${cfg.roadmapHeading})\\b`, "i");
    let inRoadmap = false;
    let fenceAt = 0;
    let fenceBody = 0;
    lines.forEach((l, i) => {
      if (/^##\s+/.test(l) && !fenceAt) inRoadmap = headingRe.test(l);
      if (!inRoadmap) return;
      if (/^\s*```/.test(l)) {
        if (!fenceAt) {
          fenceAt = i + 1;
          fenceBody = 0;
        } else {
          if (fenceBody >= 1) {
            add("roadmap-code", fenceAt, "roadmap written as a code block; use a table with phase, date, and outcome");
          }
          fenceAt = 0;
          fenceBody = 0;
        }
        return;
      }
      if (fenceAt) fenceBody++;
    });
    // an unterminated fence in the roadmap section is already reported by fence-balance
  }

  // --- one sentence per line ---------------------------------------------------------------
  // A paragraph wrapped at 100 characters hides 70-word sentences: the reader sees four short
  // lines. One sentence per line makes length visible in the diff.
  // Checked per LINE, not per paragraph: wrapping a paragraph over several lines is fine, and
  // each line then holds one sentence. What is not fine is one line holding two, because then
  // the diff of a single-sentence edit rewrites the whole paragraph.
  if (!isRuleDoc) {
    lines.forEach((l, i) => {
      if (mask[i] || isTableRow(l) || isHeading(l) || /^\s*<!--/.test(l)) return;
      const body = l.replace(/^\s*>\s?/, "").trim();
      if (body === "") return;
      if (isHeaderPair(body)) return;
      const sents = sentencesOf(body, guard).filter(isSentence);
      if (sents.length > 1) {
        add("sentence-split", i + 1, `${sents.length} sentences on one line; put each sentence on its own line`);
      }
    });
  }

  // --- sentence length ---------------------------------------------------------------------
  for (const u of proseUnits(lines, mask)) {
    for (const s of sentencesOf(u.text, guard)) {
      if (!isSentence(s)) continue;
      const n = wordCount(s);
      if (n > LIMITS.sentenceHard) {
        add("sentence-long", u.start, `${n} words (hard limit ${LIMITS.sentenceHard}): "${s.slice(0, 60)}..."`);
      } else if (n > LIMITS.sentence) {
        warn("sentence-target", u.start, `${n} words (target ${LIMITS.sentence}): "${s.slice(0, 60)}..."`);
      }
    }
  }

  // --- fragment sentences: a sentence that starts mid-thought -------------------------------
  // "...saved manually. not a tracking table, because ..." The second fragment has no subject
  // because its subject lives in the sentence before the period. Only a lowercase closed-class
  // start word triggers this, so an identifier ("unique_visitors reads ...") never matches.
  if (!isRuleDoc && cfg.preset.fragmentStart) {
    const fragRe = new RegExp(`^(?:${cfg.preset.fragmentStart})$`);
    for (const u of proseUnits(lines, mask)) {
      if (/^\s*(?:[-*+]|\d+\.)\s/.test(u.text)) continue; // list items may omit the subject
      for (const s of sentencesOf(u.text, guard)) {
        if (!isSentence(s)) continue;
        const first = s.replace(/^[^\p{L}\p{N}]+/u, "").replace(/[^\p{L}\p{N}_-]+$/u, "").split(/\s+/)[0] || "";
        if (/^[a-z]/.test(first) && fragRe.test(first)) {
          add("sentence-fragment", u.start, `sentence starts with "${first}", which continues the previous thought; give it its own subject`);
        }
      }
    }
  }

  // --- list items keep their own text short ------------------------------------------------
  // The paragraph limit used to skip list items entirely ("an item may hold nested detail").
  // That exemption became a loophole: one item in a specification held 14 sentences across 38
  // lines, and a reader scrolling past sees one wall, not an item. Nested detail stays legal as
  // a child item; only the text of the item itself is bounded, and children are measured on
  // their own. Splitting sentences into child items is the sanctioned fix.
  if (!isRuleDoc) {
    for (const b of listBlocks(lines, mask)) {
      const n = sentencesOf(b.text, guard).filter(isSentence).length;
      if (n > LIMITS.paragraph) {
        add("bullet-long", b.start, `${n} sentences in one list item (limit ${LIMITS.paragraph}); make them child items or split the item`);
      }
    }
  }

  // --- contrast pattern used as rhythm ------------------------------------------------------
  if (!styleExempt) {
    const re = new RegExp(cfg.preset.contrast, "i");
    let count = 0;
    lines.forEach((l, i) => {
      if (mask[i]) return;
      if (re.test(l)) {
        count++;
        if (count > LIMITS.contrast) {
          add("contrast-repeat", i + 1, `contrast pattern used ${count} times (limit ${LIMITS.contrast}); state the positive claim directly`);
        }
      }
    });
  }

  // --- narrative paragraphs are short -------------------------------------------------------
  if (!isRuleDoc) {
    let para = [];
    let paraStart = 0;
    let inBullet = false;
    const flush = () => {
      if (para.length) {
        const n = sentencesOf(para.join(" "), guard).filter(isSentence).length;
        if (n > LIMITS.paragraph) {
          add("paragraph-long", paraStart, `${n} sentences in one paragraph (limit ${LIMITS.paragraph}); split by idea`);
        }
      }
      para = [];
      inBullet = false;
    };
    lines.forEach((l, i) => {
      if (mask[i]) return flush();
      const s = l.trim();
      if (s === "" || isTableRow(l) || isHeading(s) || /^\s*<!--/.test(s)) return flush();
      const body = s.replace(/^>\s?/, "");
      if (body.trim() === "") return flush();
      if (/^(?:[-*+]|\d+\.)\s+/.test(body)) {
        flush();
        inBullet = true;
        return;
      }
      if (inBullet) return; // continuation of a list item
      if (/^[A-Z][A-Za-z ]{1,28}:\s/.test(body)) return flush(); // header key-value line
      if (para.length === 0) paraStart = i + 1;
      para.push(body);
    });
    flush();
  }

  // --- duplicated long prose line -----------------------------------------------------------
  {
    const seen = new Map();
    lines.forEach((l, i) => {
      if (mask[i] || isTableRow(l)) return;
      const t = l.replace(/\s+/g, " ").trim();
      if (t.length < LIMITS.dupLen) return;
      if (seen.has(t)) {
        add("dup-paragraph", i + 1, `same paragraph already at line ${seen.get(t)}; keep one and link to it`);
      } else {
        seen.set(t, i + 1);
      }
    });
  }

  // --- bold used as decoration (WARN) -------------------------------------------------------
  {
    let proseChars = 0;
    let boldChars = 0;
    lines.forEach((l) => {
      if (!isProseOf(l) || isTableRow(l)) return;
      proseChars += l.length;
      for (const m of l.matchAll(/\*\*(.+?)\*\*/g)) boldChars += m[1].length;
    });
    // A ratio over a short document is noise: one bolded banner in a 200-character file is 40%.
    // The measurement only becomes meaningful once there is enough prose to have a typical line.
    if (proseChars >= LIMITS.boldRatioFloor && boldChars / proseChars > LIMITS.boldRatio) {
      warn("bold-ratio", 0, `bold is ${Math.round((boldChars / proseChars) * 100)}% of prose (limit ${LIMITS.boldRatio * 100}%)`);
    }
  }

  // --- revision notes belong in the changelog ----------------------------------------------
  {
    let notes = 0;
    lines.forEach((l, i) => {
      if (mask[i]) return;
      if (/^>?\s*\*\*(?:Catatan Revisi|Revision Note|Changelog)\s+v\d/i.test(l)) {
        notes++;
        if (notes === LIMITS.revisionNotes + 1) {
          add("revision-log", i + 1, `${notes} revision notes in the body (limit ${LIMITS.revisionNotes}); move history to CHANGELOG.md`);
        }
      }
    });
  }

  // --- link text means something out of context --------------------------------------------
  {
    const re = new RegExp(cfg.preset.vagueLink, "i");
    lines.forEach((l, i) => {
      if (mask[i]) return;
      for (const m of l.matchAll(/\[([^\]]*)\]\([^)]*\)/g)) {
        if (re.test(m[1].trim())) {
          add("vague-link", i + 1, `link text "${m[1]}" says nothing; name the destination`);
        }
      }
    });
  }

  // --- decimals use the configured separator ------------------------------------------------
  // Both separators are correct somewhere, so the direction comes from the config. "2,5" in an
  // English document reads as a malformed thousands group; "2.5" in an Indonesian document is
  // the machine-readable form the tables use, and mixing them in one document is the real bug.
  // A real thousands group is three digits, so the pattern accepts only one or two.
  if (cfg.decimalSeparator === "dot" || cfg.decimalSeparator === "comma") {
    const bad = cfg.decimalSeparator === "dot" ? /\b\d{1,3},\d{1,2}\b(?!\d)/ : /\b\d{1,3}\.\d{1,2}\b(?!\d)/;
    const want = cfg.decimalSeparator === "dot" ? "." : ",";
    lines.forEach((l, i) => {
      if (mask[i] || isTableRow(l)) return;
      const m = bad.exec(l.replace(/`[^`]*`/g, ""));
      if (m) {
        add("decimal-comma", i + 1, `"${m[0]}" uses the wrong decimal separator; this project uses "${want}"`);
      }
    });
  }

  return { fails, warns };
}

/** A header key-value line (`Status: Draft`, `Scope: docs/**`) is not a sentence. */
function isHeaderPair(body) {
  return /^[A-Z][A-Za-z ]{1,28}:\s/.test(body);
}

/** A line that carries prose, not a heading, table, fence, comment, or banner. */
function isProseOf(l) {
  const s = l.trim();
  if (s === "") return false;
  if (/^[#|<!]/.test(s)) return false;
  return true;
}
