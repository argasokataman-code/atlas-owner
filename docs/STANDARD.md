# DOCUMENTATION STANDARD

| Field | Value |
|---|---|
| Date | YYYY-MM-DD |
| Status | Draft |
| Owner | Documentation Lead |
| Author | (fill in) |
| Classification | INTERNAL |

Scope: every governed markdown document. Excludes archives, generated indexes, and design assets.
Status: active. `node scripts/docguard.mjs` enforces every rule that can be measured.

> This document binds the shape of documents, not their content. Business rules stay in the
> requirements document. Every rule here names the gate that enforces it. A rule without a gate
> is decoration, and `node scripts/rules-check.mjs` fails when the two lists disagree.

## 1. SCOPE

### 1.1 Which documents are governed

Documents live in `docs/<topic>/<FILE>.md`. That layout gives every document one folder, one
index, and one changelog.

| Path | Governed | Notes |
|---|---|---|
| `docs/<topic>/*.md` | yes | one topic per folder |
| `docs/INDEX.md` | generated | written by `scripts/docindex.mjs` |
| `docs/<topic>/INDEX.md` | generated | section map, do not edit |
| `docs/<topic>/CHANGELOG.md` | yes | version history, newest first |
| `docs/archive/**` | no | frozen releases, never edited |
| `design/**` | no | design artefacts, not documents |

### 1.2 What a governed document must contain

| Part | Requirement | Gate |
|---|---|---|
| H1 | exactly one, carrying the version | `h1` |
| Header | date, status, owner | `header-required` |
| Classification | banner plus a classification field, when the project is classified | `secret-banner`, `classification` |
| Author | recorded when the project requires a named author | `author` |
| Owner | a role, not a person, when owner and author are separate fields | `owner-role` |
| Sections | numbered, unique, ascending | `heading-numbered`, `heading-dup`, `heading-order` |

## 2. STYLE

### 2.1 Language

Write in one language per document. Machine identifiers, table column names, and code stay in
English regardless of the prose language, so a tool can read the contract.

| Rule | Gate |
|---|---|
| No first-person pronouns in reference documents | `first-person` |
| No filler phrases | `slop` |
| No two hedges in one sentence | `hedge-stack` |
| No opener that delays the point | `delayed-opener` |
| No closing sentence that restates the paragraph | `summary-closer` |
| Contrast used at most once per document | `contrast-repeat` |
| One decimal separator across the project | `decimal-comma` |
| No em dash or en dash in prose | `dash` |

### 2.2 Sentences and paragraphs

| Rule | Limit | Gate |
|---|---|---|
| One sentence per line | - | `sentence-split` |
| Sentence starts with its own subject | - | `sentence-fragment` |
| Sentence length, hard | 40 words | `sentence-long` |
| Sentence length, target | 26 words | `sentence-target` |
| Narrative paragraph length | 5 sentences | `paragraph-long` |
| List item text length | 5 sentences | `bullet-long` |
| Prose line length | 400 characters | `prose-long` |
| Comma run of short items | 5 items | `prose-list` |
| One unordered marker per document | - | `list-marker` |

One sentence per line is not cosmetic. A paragraph wrapped at 100 characters hides a 70-word
sentence behind four short lines, and the reviewer never sees it.

### 2.3 Abbreviations

Every abbreviation is expanded on first use, or listed in a glossary table.

| Rule | Gate |
|---|---|
| Abbreviation used without an expansion | `abbrev-undefined` |

## 3. STRUCTURE

### 3.1 Tables

| Rule | Limit | Gate |
|---|---|---|
| No blank line inside a table | - | `table-blank` |
| Every row has the header's column count | - | `table-cols` |
| No empty cell | - | `empty-cell` |
| Cell length | 400 characters | `cell-long` |
| Row length | 600 characters | `row-long` |

An empty cell hides a missing answer. Write `-` when the value is genuinely absent, so the reader
knows the question was asked.

### 3.2 Headings

| Rule | Gate |
|---|---|
| No skipped level | `heading-level` |
| Numbers unique and ascending among siblings | `heading-dup`, `heading-order` |

### 3.3 Roadmaps

A roadmap is a table with phase, date, and outcome. A code block freezes the roadmap: dates stop
sorting and status stops updating.

| Rule | Gate |
|---|---|
| Roadmap written as a code block | `roadmap-code` |

## 4. DIAGRAMS

GitHub, GitLab, and most markdown previewers render Mermaid natively. A rendered diagram can be
read at a glance; an ASCII box drawing cannot be edited without breaking every following line.

### 4.1 Diagram rules

| Rule | Limit | Gate |
|---|---|---|
| Flow documents contain at least one Mermaid block | - | `diagram-required` |
| A section named or narrated as a flow draws it | 3 markers | `diagram-flow` |
| A section longer than 250 lines carries its own diagram | 250 lines | `diagram-section` |
| No box-drawing characters outside a Mermaid block | - | `diagram-ascii` |
| Mermaid block parses | - | `mermaid-valid` |
| Every fence declares a language | - | `fence-lang` |
| Fences balanced | - | `fence-balance` |

`mermaid-valid` catches the failures that actually happen:

| Failure | Why it breaks |
|---|---|
| Unknown diagram type | GitHub shows raw text instead of a picture |
| Unquoted label holding `(` `)` `:` | Mermaid reads the character as syntax |
| Odd number of quotes on a line | the label swallows the rest of the block |
| Unbalanced bracket outside quotes | the parser stops at the wrong node |
| `subgraph` without matching `end` | the rest of the diagram is nested wrongly |
| Clock time `00:00` inside `timeline` | `:` splits the columns |

The gate does not judge layout or meaning. Preview the diagram before publishing.

### 4.2 Choosing a diagram type

| Question the document answers | Type |
|---|---|
| What happens in what order | `flowchart TD` |
| Who talks to whom, in time | `sequenceDiagram` |
| What states an entity moves through | `stateDiagram-v2` |
| What the data looks like | `erDiagram` |
| When things happen on a calendar | `timeline`, `gantt` |

## 5. REFERENCES

| Rule | Gate |
|---|---|
| Another document is referenced as a markdown link, not plain text | `links` |
| The link target exists | `dead-link` |
| The anchor names a heading in the target | `anchor` |
| No reference to a line number | `doc-line-ref` |
| Link text means something out of context | `vague-link` |

A line number is wrong within one commit. Cite the section anchor instead.

## 6. VERSIONING

### 6.1 One version, one frozen file

| Rule | Gate |
|---|---|
| H1 carries a version | `release-version` |
| The document carries a date | `release-date` |
| `CHANGELOG.md` has a dated entry for that version | `changelog-entry` |
| A frozen file exists for that version | `release-missing` |
| The live document is byte-identical to the frozen file | `release-drift` |
| Frozen files follow `<document>@v<version>-<YYYY-MM-DD>.md` | `release-name` |

The order of operations for every content change:

1. edit the document;
2. raise the version in the H1;
3. add `## [<version>] - <YYYY-MM-DD>` to `CHANGELOG.md`;
4. `node scripts/docguard.mjs --cut`;
5. `node scripts/docindex.mjs`.

Step 4 is what makes `release-drift` pass. Skipping step 2 or 3 is a FAIL, not a warning,
because a version without a date cannot be reconstructed from history.

### 6.2 Filenames

No version in the filename. `docs/brs/BRS-project.md`, not `BRS-project-V2.md`. The version lives
in the H1 and in `CHANGELOG.md`; the filename stays stable so links never break.

## 7. IDENTIFIERS

Requirement identifiers are stable and unique across the project.

| Rule | Gate |
|---|---|
| No duplicated identifier | checked by your requirements linter |
| Identifiers referenced from a lower document exist in the higher one | checked by your chain linter |

Use `BR-` for business rules, `FR-` for functional requirements, `NFR-` for non-functional
requirements, `AC-` for acceptance criteria. A lower document may cite an identifier from a higher
document; it may not invent one.

## 8. GATE TABLE

One row per gate. `node scripts/docguard.mjs --rules` prints the implemented list; this table must
match it exactly.

| Gate | Severity | What it prevents |
|---|---|---|
| `abbrev-undefined` | FAIL | abbreviation the reader cannot resolve |
| `anchor` | FAIL | link to a heading that does not exist |
| `author` | FAIL | unnamed author when the project requires one |
| `bold-ratio` | WARN | bold used as decoration |
| `cell-long` | FAIL | unreadable table cell |
| `changelog-entry` | FAIL | version with no dated changelog entry |
| `changelog-missing` | FAIL | version history with nowhere to live |
| `classification` | FAIL | missing classification field |
| `contrast-repeat` | FAIL | "not X but Y" used as rhythm |
| `dash` | FAIL | em dash or en dash in prose |
| `dead-link` | FAIL | link that leads nowhere |
| `decimal-comma` | FAIL | mixed decimal separators |
| `delayed-opener` | FAIL | opener that postpones the point |
| `diagram-ascii` | FAIL | box drawing instead of a diagram |
| `diagram-flow` | FAIL | flow section that draws nothing |
| `diagram-required` | FAIL | flow document with no diagram |
| `diagram-section` | FAIL | long section with no diagram of its own |
| `doc-line-ref` | FAIL | reference to a line number |
| `dup-paragraph` | FAIL | the same paragraph twice |
| `empty-cell` | FAIL | table cell that hides a missing answer |
| `fence-balance` | FAIL | unclosed code fence |
| `fence-lang` | FAIL | fence with no language |
| `first-person` | FAIL | reference document written as a message |
| `h1` | FAIL | zero or several titles |
| `header-required` | FAIL | missing date, status, or owner |
| `heading-dup` | FAIL | two sections with the same number |
| `heading-level` | FAIL | skipped heading level |
| `heading-numbered` | FAIL | unnumbered section |
| `heading-order` | FAIL | section numbers out of order |
| `hedge-stack` | FAIL | two hedges in one sentence |
| `links` | FAIL | reference written as plain text |
| `list-marker` | FAIL | unordered marker changes mid-document |
| `mermaid-valid` | FAIL | diagram that will not render |
| `owner-role` | FAIL | owner named as a person instead of a role |
| `paragraph-long` | FAIL | paragraph that hides its own structure |
| `bullet-long` | FAIL | list item that became a section of its own |
| `prose-list` | WARN | closed set padded into a paragraph |
| `prose-long` | FAIL | one giant prose line |
| `release-date` | FAIL | document with no date |
| `release-drift` | FAIL | document edited after its release |
| `release-manifest` | FAIL | release list missing |
| `release-missing` | FAIL | no frozen file for the current version |
| `release-name` | FAIL | frozen file named unpredictably |
| `release-version` | FAIL | H1 with no version |
| `revision-log` | FAIL | change history inside the document |
| `roadmap-code` | FAIL | roadmap frozen in a code block |
| `row-long` | FAIL | unreadable table row |
| `secret-banner` | FAIL | classified document without its banner |
| `sentence-fragment` | FAIL | sentence that starts mid-thought |
| `sentence-long` | FAIL | sentence over the hard limit |
| `sentence-split` | FAIL | two sentences on one line |
| `sentence-target` | WARN | sentence over the target length |
| `slop` | FAIL | filler phrase |
| `status-value` | FAIL | status outside the allowed set |
| `summary-closer` | FAIL | closing sentence that adds nothing |
| `table-blank` | FAIL | table split by a blank line |
| `table-cols` | FAIL | row that shifts columns |
| `todo-marker` | FAIL | unfinished work left in the document |
| `vague-link` | FAIL | link text that says nothing |
