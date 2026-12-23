// config.mjs — one place that answers "which documents, which language, which limits".
//
// Every project names its documents differently and writes in a different language. The rules
// are the same; the nouns and the forbidden words are not. So the gates stay fixed and the
// nouns live in `docguard.config.json`.

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_NAMES = ["docguard.config.json", "docs/documentation.config.json", ".docguard.json"];

/** Bundled language presets. A project may override any key in its own config. */
const PRESETS = {
  id: {
    // Indonesian months, for the "D Bulan YYYY" date format.
    months: ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"],
    statusValues: ["Draft", "Review", "Disetujui", "Arsip"],
    // First-person pronouns that make a reference document sound like a message.
    firstPerson: "\\b(kita|kami|kalian)\\b",
    // Filler phrases. Matched case-insensitively as substrings.
    slop: [
      "pada akhirnya", "perlu dicatat bahwa", "tidak dapat dipungkiri",
      "seiring dengan perkembangan", "di era digital", "mari kita", "tidak hanya",
      "sebagai kesimpulan",
    ],
    // Confidence stacking, delayed openers, and summarizing closers.
    hedge: "\\b(?:mungkin|berpotensi|bisa jadi|kemungkinan besar|agaknya|sepertinya|tampaknya|diduga)\\b",
    opener: "^(?:perlu diketahui|pada dasarnya|sebagaimana diketahui|sudah jelas bahwa|tidak dapat dipungkiri|pada kenyataannya|intinya)\\b",
    closer: "\\b(?:sebagai kesimpulan|secara ringkas|singkatnya|dapat disimpulkan|demikianlah|alhasil|sebagai penutup)\\b",
    // Contrast pattern: "bukan X, tapi Y".
    contrast: "\\bbukan\\b[^.;]{2,80}\\b(?:tapi|melainkan)\\b",
    // Words a sentence may not start with: starting there means the sentence continues a
    // thought that belongs to the previous one. Only the lowercase form is flagged, so an
    // identifier ("unique_visitors ...") or a capitalized proper start never matches.
    fragmentStart: "bukan|karena|dan|tapi|tetapi|namun|atau|jika|kalau|sehingga|supaya|yaitu|yakni|serta|lalu|kemudian|meski|walaupun|tanpa|termasuk|seperti|dengan|untuk|dari|pada|dalam|antara|sebagai|adalah|akan|bisa|harus|wajib|tidak|belum|sudah|bahkan|justru|hanya|cuma|secara|lewat|per",
    // Section names that promise a diagram, and words that narrate a step sequence.
    flowWords: "alur|skenario|urutan|langkah|proses|interaksi|siklus|alur kerja|transisi status",
    stepMarkers: "kemudian|lalu|selanjutnya|setelah itu|berikutnya|akhirnya",
    // Abbreviations that commonly lose their meaning in a document. Value = expansion.
    abbrev: {
      RBAC: "Role-Based Access Control",
      KMS: "Key Management Service",
      RPO: "Recovery Point Objective",
      RTO: "Recovery Time Objective",
      SBOM: "Software Bill of Materials",
      CSP: "Content Security Policy",
      HSTS: "HTTP Strict Transport Security",
      TOTP: "Time-based One-Time Password",
      OTP: "One-Time Password",
      OWASP: "Open Worldwide Application Security Project",
      ASVS: "Application Security Verification Standard",
      HMAC: "Hash-based Message Authentication Code",
      PII: "Personally Identifiable Information",
      KYC: "Know Your Customer",
      WAF: "Web Application Firewall",
      CDN: "Content Delivery Network",
      ISR: "Incremental Static Regeneration",
      GMV: "Gross Merchandise Value",
      PJP: "Penyedia Jasa Pembayaran",
      TTL: "Time To Live",
      SLA: "Service Level Agreement",
      UUID: "Universally Unique Identifier",
      NPWP: "Nomor Pokok Wajib Pajak",
      CTA: "Call To Action",
      MLM: "Multi-Level Marketing",
      SEO: "Search Engine Optimization",
      SSG: "Static Site Generation",
      CI: "Continuous Integration",
      FK: "Foreign Key",
    },
    vagueLink: "^(klik|klik di sini|di sini|baca selengkapnya|selengkapnya|tautan|link)$",
    // Words that mark a value as a role rather than a person. Localized, because "Tim Platform"
    // must pass in an Indonesian document while "Budi Santoso" must fail.
    roleNoun: "",
  },
  en: {
    months: ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"],
    statusValues: ["Draft", "Review", "Approved", "Archived"],
    firstPerson: "\\b(we|our|us|I|my)\\b",
    slop: [
      "at the end of the day", "it is worth noting that", "needless to say",
      "in today's fast-paced", "let's dive in", "not only that",
      "in conclusion", "as we all know",
    ],
    hedge: "\\b(?:possibly|potentially|maybe|perhaps|arguably|it seems|apparently)\\b",
    opener: "^(?:it is worth noting|needless to say|as we all know|obviously|clearly|at the end of the day)\\b",
    closer: "\\b(?:in conclusion|to sum up|in summary|all in all|to conclude)\\b",
    contrast: "\\bnot\\b[^.;]{2,80}\\b(?:but|rather)\\b",
    // Words a sentence may not start with: starting there means the sentence continues a
    // thought that belongs to the previous one. Only the lowercase form is flagged, so an
    // identifier ("page_view_monthly holds data") or a capitalized proper start never matches.
    fragmentStart: "the|a|an|and|but|or|because|since|which|that|this|these|those|it|they|we|you|in|on|at|to|for|from|with|as|by|if|when|while|so|however|thus|there|will|can|should|must|has|have|had|is|are|was|were|not|than|then|also|only|just|such|into|via|per|of",
    // Section names that promise a diagram, and words that narrate a step sequence.
    flowWords: "flow|flows|scenario|scenarios|sequence|walkthrough|process|workflow|lifecycle|interaction|happy path|state transition",
    stepMarkers: "then|next|after that|finally|afterwards|subsequently",
    abbrev: {
      RBAC: "Role-Based Access Control",
      KMS: "Key Management Service",
      RPO: "Recovery Point Objective",
      RTO: "Recovery Time Objective",
      SBOM: "Software Bill of Materials",
      CSP: "Content Security Policy",
      HSTS: "HTTP Strict Transport Security",
      TOTP: "Time-based One-Time Password",
      OTP: "One-Time Password",
      OWASP: "Open Worldwide Application Security Project",
      ASVS: "Application Security Verification Standard",
      HMAC: "Hash-based Message Authentication Code",
      PII: "Personally Identifiable Information",
      KYC: "Know Your Customer",
      WAF: "Web Application Firewall",
      CDN: "Content Delivery Network",
      ISR: "Incremental Static Regeneration",
      GMV: "Gross Merchandise Value",
      TTL: "Time To Live",
      SLA: "Service Level Agreement",
      UUID: "Universally Unique Identifier",
      CTA: "Call To Action",
      MLM: "Multi-Level Marketing",
      SEO: "Search Engine Optimization",
      SSG: "Static Site Generation",
      CI: "Continuous Integration",
      FK: "Foreign Key",
    },
    vagueLink: "^(click|click here|here|read more|link|this)$",
    roleNoun: "",
  },
};

/**
 * Numeric limits. These are read by the gates AND by the config check, so a project that
 * copies a limit into its own config and drifts is caught.
 */
export const LIMITS = {
  cell: 400,
  row: 600,
  prose: 400,
  revisionNotes: 3,
  boldRatio: 0.1,
  boldRatioFloor: 2000, // characters of prose before the ratio means anything
  dupLen: 200,
  sentence: 26,      // target, WARN above
  sentenceHard: 40,  // hard limit, FAIL above
  contrast: 1,       // "not X but Y" allowed once per document
  paragraph: 5,      // narrative paragraph max sentences
  lineBreak: 100,    // soft wrap target
  listRun: 5,        // comma-separated short items before prose must become a list
  flowMarkers: 3,    // step-sequence words in a diagramless section before it must draw
};

// Role words that are never a person's name. Shared by every preset.
const ROLE_NOUNS = [
  "owner", "lead", "manager", "team", "architect", "engineer", "director", "head", "board",
  "office", "group", "squad", "chapter", "guild", "committee", "council", "product", "engineering",
  "security", "legal", "finance", "operations", "support", "docs", "documentation", "platform",
  "tim", "kepala", "manajer", "direktur", "divisi", "unit", "departemen", "panitia", "komite",
  "dewan", "kantor", "kelompok", "pemilik", "pengelola", "penanggung", "pengurus",
].join("|");

const DEFAULT_CONFIG = {
  language: "en",
  documents: [],
  // Paths exempt from prose style rules because they quote forbidden patterns as examples.
  ruleDocs: [],
  // Files that are loaded but never linted for shape (changelogs, indexes).
  generated: ["INDEX.md", "CHANGELOG.md", "RELEASES.md", "README.md"],
  // Archive directories excluded from every gate.
  exclude: ["docs/archive/**", "docs/arsip/**"],
  header: {
    // Field names as they appear in the document. A non-English project maps these, so the
    // gate does not force English headers onto an Indonesian BRS.
    keys: {
      date: "Date",
      status: "Status",
      owner: "Owner",
      author: "Author",
      classification: "Classification",
    },
    // Which of the keys must be present. Values are the logical names above.
    required: ["date", "status", "owner"],
    statusValues: null,
    author: null,
    classification: null,
    classificationBanner: null,
  },
  // Heading text that marks a roadmap/plan section, whose content must be a table.
  roadmapHeading: "(roadmap|plan|milestone|rencana|peta jalan)",
  // Which decimal separator documents must use: "dot" (1,000.5 style), "comma" (1.000,5 style),
  // or null to skip the check. Set per project because both are correct somewhere.
  decimalSeparator: "dot",
  sentences: {
    // Abbreviations whose period does not end a sentence. Bare words only, no trailing period.
    guard: "dll|dsb|dst|etc|vs|hlm|vol|th|No|PT|CV|a\\.l|s\\.d|mis|dgn|sbg|e\\.g|i\\.e",
  },
  // Release tracking. Disabled unless a releases directory is configured.
  release: { dir: null, manifest: "RELEASES.md" },
  // `required` lists globs for documents that describe a flow. `sectionMaxLines` caps how long a
  // section may run without its own diagram; null disables the distance rule.
  mermaid: { required: [], sectionMaxLines: 250 },
  // The document that lists every rule with its gate id. `rules-check` compares the two lists.
  standardDoc: "docs/STANDARDS.md",
};

function globToRegex(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

export function matchesAny(path, globs) {
  return globs.some((g) => globToRegex(g).test(path));
}

/** Find the config file. Returns null when the project has none (gates then do nothing). */
export function findConfig(root) {
  for (const name of CONFIG_NAMES) {
    const p = join(root, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function mergePreset(cfg) {
  const base = PRESETS[cfg.language || "en"];
  if (!base) throw new Error(`unknown language preset "${cfg.language}"; available: ${Object.keys(PRESETS).join(", ")}`);
  const out = { ...DEFAULT_CONFIG, ...cfg };
  out.preset = base;
  out.language = cfg.language || "en";
  out.header = { ...DEFAULT_CONFIG.header, ...(cfg.header || {}) };
  out.header.keys = { ...DEFAULT_CONFIG.header.keys, ...(cfg.header?.keys || {}) };
  out.sentences = { ...DEFAULT_CONFIG.sentences, ...(cfg.sentences || {}) };
  out.release = { ...DEFAULT_CONFIG.release, ...(cfg.release || {}) };
  out.standardDoc = cfg.standardDoc || DEFAULT_CONFIG.standardDoc;
  out.mermaid = { ...DEFAULT_CONFIG.mermaid, ...(cfg.mermaid || {}) };
  // Status values, forbidden words, and abbreviations come from the preset unless overridden.
  out.header.statusValues = out.header.statusValues || base.statusValues;
  out.roadmapHeading = cfg.roadmapHeading || DEFAULT_CONFIG.roadmapHeading;
  out.decimalSeparator = cfg.decimalSeparator === undefined ? DEFAULT_CONFIG.decimalSeparator : cfg.decimalSeparator;
  out.preset.firstPerson = base.firstPerson;
  out.preset.slop = base.slop;
  out.preset.hedge = base.hedge;
  out.preset.opener = base.opener;
  out.preset.closer = base.closer;
  out.preset.contrast = base.contrast;
  // A project may override the closed-class start-word list in its own config.
  out.preset.fragmentStart = cfg.fragmentStart || base.fragmentStart;
  out.preset.flowWords = cfg.flowWords || base.flowWords;
  out.preset.stepMarkers = cfg.stepMarkers || base.stepMarkers;
  out.preset.abbrev = { ...base.abbrev, ...(cfg.abbrev || {}) };
  out.preset.vagueLink = base.vagueLink;
  // Role words are shared across languages on purpose: "Engineering Lead" is a role in an
  // Indonesian document too, and a per-language list would reject it. A project can extend the
  // list with `header.roleNouns`.
  out.preset.roleNoun = [ROLE_NOUNS, cfg.header?.roleNouns].filter(Boolean).join("|");
  out.preset.months = base.months;
  return out;
}

/** Build the sentence-boundary guard regex from the config. */
export function sentenceGuard(cfg) {
  const months = cfg.preset.months.join("|");
  return new RegExp(
    [
      // Abbreviations the project listed.
      `\\b(?:${cfg.sentences.guard})\\.$`,
      // Rule identifiers and versions: "FR-149.", "v2.86."
      String.raw`\b[A-Z]{2,}-[0-9]+[a-z]?\.$`,
      String.raw`\bv?\d+(?:\.\d+)+\.$`,
      // Single initials: "J. Smith"
      String.raw`\b[A-Z]\.$`,
      // Month names in dates: "7 December 2026." is an end, "7 Dec. 2026" is not.
      `\\b(?:${months})\\.$`,
    ].join("|"),
  );
}

export function loadConfig(root) {
  const path = findConfig(root);
  if (!path) return null;
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const cfg = mergePreset(raw);
  cfg.configPath = path;
  return cfg;
}

/**
 * Documents governed by the standard.
 *
 * Two layouts are supported because both are common: an explicit `documents` list, or automatic
 * discovery of every markdown file one level under `docs/` (the `docs/<document>/FILE.md` layout
 * this standard recommends). Generated files and excluded globs are dropped here, so every gate
 * receives the same list.
 */
export function documentPaths(root, cfg, readDir) {
  if (cfg.documents.length) return cfg.documents;
  const out = [];
  const docsRoot = join(root, "docs");
  if (!existsSync(docsRoot)) return out;
  for (const entry of readDir(docsRoot)) {
    if (!entry.endsWith(".md")) continue;
    if (cfg.generated.includes(entry)) continue;
    out.push(`docs/${entry}`);
  }
  for (const dir of readDir(docsRoot, { directories: true })) {
    for (const entry of readDir(join(docsRoot, dir))) {
      if (!entry.endsWith(".md")) continue;
      if (cfg.generated.includes(entry)) continue;
      out.push(`docs/${dir}/${entry}`);
    }
  }
  return out;
}
