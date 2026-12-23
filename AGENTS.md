# AGENTS.md: Atlas Owner

Atlas Owner is a Product Owner graph memory for any project.
It stores knowledge in a modular JSON graph, exposes a CLI, and ships an opencode enforce plugin.
The runtime has zero dependencies and requires Node 18 or newer.

Read this file before changing the repo.
Ask the user when a rule here conflicts with an instruction.
Documentation shape follows [docs/STANDARD.md](docs/STANDARD.md).

## 1. Repository map

| Path | Purpose |
|---|---|
| `skill/SKILL.md` | opencode skill with PO behavior and protocol |
| `skill/scripts/atlas.mjs` | CLI for `init`, `record`, `query`, `get`, and `check` |
| `plugin/index.js` | opencode plugin that scaffolds `atlas/` and injects `atlas/PROTOCOL.md` |
| `README.md` | install and usage documentation |

There is no build step and no test framework.
Do not add dependencies.

## 2. Hard rules

- **CLI-first**: the AI never reads `atlas/*.json` raw.
   All reads and writes go through `atlas.mjs`, so token use matches the answer size.
- **Zero deps**: standard library only (`node:fs`, `node:path`, `node:os`).
- **PROTOCOL sync**: the template lives in `skill/scripts/atlas.mjs` and `plugin/index.js`.
   Both `ponytail:` copies must change together, and the injected text stays short.
- **Limits**: `LIMITS` in `atlas.mjs` caps summary at 140 chars, node file at 200 lines, shard at 300 nodes.
   Auto-split applies, and `ATLAS_MAX_SHARD` overrides the size, so never raise a limit silently.
- **Quality gates**: schema v6 enforces four checks in `check`.
   Active `auto` nodes stay at or below 25 percent, with WARN above 10 percent.
   One node stays at or below 60 percent of edges, with WARN above 30 percent.
   A `change:` or `verify:` summary needs a `nodes/<fitur>/{ID}.md` detail file, and `words_index.json` rejects junk keys.
   `record` rejects log-line summaries, and the plugin never auto-records edits or bash.
- **Node types**: requirement, feature, task, bug, decision, positive, negative, edge, pitfall.
- **Statuses**: active, done, fixed, open, archived.
- **Edges**: fixes, caused, led_to, relates, blocks, depends, contradicts, example_of, implements, satisfies.
- **Seed rule**: exactly one node may be edge-less, and that node is the graph seed.
   Orphans are an integrity error, and `check` derives the seed from data, never from `manifest.seed_id`.

## 3. Verify before committing

```bash
node --check skill/scripts/atlas.mjs
node --check plugin/index.js
node selftest.mjs

cd /tmp && rm -rf atv && mkdir atv && A=<repo>/skill/scripts/atlas.mjs
node "$A" init atv
node "$A" record --id REQ-001 --type requirement --status active --tags core --summary "seed req" atv
node "$A" record --type feature --status active --tags seo --summary "hreflang" --conn "REQ-001:satisfies" atv
node "$A" check atv
node "$A" query "hreflang" atv
```

Also run the plugin smoke with a small node one-liner like the one in the `plugin/index.js` header comments.
That smoke covers scaffold, config inject, legacy skip, and home skip.

Documentation gates run from the repo root:

```bash
node scripts/docguard.mjs
node scripts/docindex.mjs --check
node scripts/rules-check.mjs
```

## 4. Changing behavior

- A CLI behavior change updates `skill/SKILL.md`, `README.md`, and both PROTOCOL templates together.
  Three places, one feature.
- A new node or edge type updates `TYPES` and `CONN_TYPES` in `atlas.mjs`, both PROTOCOL and RULES texts, and the `skill/SKILL.md` tables.
- `check` stays strict because it is the only integrity gate for user data.
- A new quality gate adds its mutation to `selftest.mjs` in the same change.

## 5. Commit style

Use Conventional Commits with a subject of 50 chars or fewer.
Keep `skill/`, `plugin/`, and doc changes for one logical change in the same commit.
