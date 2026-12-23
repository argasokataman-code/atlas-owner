---
name: atlas-owner
description: Product Owner graph memory for any project that turns requirements, features, decisions, bugs, tasks, and roadmap context into a JSON-backed graph so the AI behaves like a PO who remembers everything; use when the project has an `atlas/` folder or when the user says "atlas", "insinyur-atlas", "atlas-owner", "graph memory", "PO knowledge", "remember this for later", or asks the AI to recall past decisions, bugs, or feature context
---

# Atlas Owner: Product Owner Graph Memory

Atlas is a persistent graph memory built for Product Owner behavior.
Every fact about a project is one node: a requirement, feature, decision, bug, task, or gotcha.
Nodes connect via typed edges and live in a plain `atlas/` folder, so the graph works in any project, language, or AI that reads Markdown and JSON.

**Scales to 10k+ nodes** because nodes live in auto-split shards.
The AI never reads raw index files and always talks through the CLI, so context cost matches what you retrieve, not the whole graph.

## 1. Structure

| Path under `atlas/` | Purpose |
|---|---|
| `manifest.json` | meta: `schema_version`, `active_shard`, `node_count`, `seed_id`, `next_seq`, `pruned_count`, `last_prune_at`, `path_features` |
| `index.{n}.json` | node shards, auto-split at 300 nodes each |
| `id_map.json` | id to shard map (O(1) get, dup/conn checks) |
| `tags_index.json` | tag to `[{id, shard}]` map |
| `words_index.json` | word to `[{id, shard}]` map (query candidate hint) |
| `symbol_index.json` | symbol to `[{id, shard}]` map (`scan --symbols`) |
| `features/<fitur>/*.md` | per-feature node groupings (derived from active nodes; rebuilt on every mutation, checked by `features-fresh`) |
| `nodes/<fitur>/{ID}.md` | optional per-node detail grouped by feature folder (same as `features/`), max 200 lines; flat `nodes/{ID}.md` is legacy |
| `PROTOCOL.md` | retrieval rules injected into context by the plugin |
| `rules.md` | node and edge format rules |

## 2. CLI (the only way to touch the graph)

```bash
  # <atlas> = path to atlas.mjs. Resolve once, do not guess:
  #   1. command -v atlas            # npm global bin, if installed
  #   2. this skill's scripts/atlas.mjs   # skill copy (no skill/ subfolder)
  #   3. <repo>/skill/scripts/atlas.mjs   # repo checkout
ATLAS=$(command -v atlas || echo "$HOME/.config/opencode/skills/atlas-owner/scripts/atlas.mjs")
node "$ATLAS" init [dir]                                   # scaffold
node "$ATLAS" record --id TASK-003 --type task --status done \
    --tags seo,router --summary "max 140 chars" \
    --conn "BUG-001:fixes,DEC-002:led_to" [--file nodes/<fitur>/TASK-003.md] [--loc file:line] [--commit hash] [dir]
node "$ATLAS" query "keywords" [--tags a,b] [--limit 5] [--compact] [--all] [--since N] [--feature F] [--features] [dir]
node "$ATLAS" recent [--limit 10] [dir]                    # newest nodes
node "$ATLAS" get ID [dir]
node "$ATLAS" context <filepath> [dir]                     # infer feature from file, list nodes
node "$ATLAS" feature <nama> --paths a,b,c [dir]           # map path-prefix -> feature
node "$ATLAS" update ID --status archived [dir]            # change status/summary/tags
node "$ATLAS" update|delete --filter "type=task&status=done&tags=auto" [--dry-run] [dir]  # bulk by filter
node "$ATLAS" prune [--days N] [--dry-run] [--force] [dir] # archive auto noise (any tag combo) + old done tasks
node "$ATLAS" migrate [dir]                                # schema auto-migrate + backup
node "$ATLAS" edit ID [dir]                                # open detail file in $EDITOR
node "$ATLAS" cluster [dir]                                # group active nodes by topic
node "$ATLAS" export --stats [dir]                         # dump graph / counts by type
node "$ATLAS" verify [dir]                                 # check + dangling-conn integrity
node "$ATLAS" stat [dir]                                   # one-line counts
node "$ATLAS" scan [dir] [--symbols]                       # code-walk map (idempotent)
node "$ATLAS" rebuild [dir]                                # fix id_map/tags/words/features drift
node "$ATLAS" doctor                                       # version drift check
node "$ATLAS" check [dir]                                  # integrity + limits
```

`--id` is optional and auto-generated as `{PREFIX}-{NNN}` from `--type`.
The first ever node is the graph seed and may omit `--conn`; later nodes need at least one edge.
IDs must match `{PREFIX}-{NNN}`, which blocks path traversal.

## 3. Token discipline

**Never read `atlas/*.json` raw.**
Always follow this order:

- `atlas query "<topic>"` returns compact matches: id, type, tags, summary, and the `+md` flag.
- `atlas get ID` returns the full node and its detail file.
- Walk `conn` edges via `atlas get` only when needed.

The CLI reads files internally and returns only what you asked for.
On a 10k-node graph, context stays at the size of the answer, not the memory.

## 4. Enforced limits

| Limit | Value | Enforced by |
|---|---|---|
| summary | ≤ 140 chars | `record` + `check` |
| node detail file | ≤ 200 lines | `record --file` + `check` |
| nodes per shard | ≤ 300 | auto-split on `record`, checked |
| conn | ≥ 1 edge (except seed) | `record` + `check` |
| conn | no self-loop or duplicate | `record` + `check` |
| id | `{PREFIX}-{NNN}` format | `record` + `get` + `check` |
| id_map, tags_index, node_count | no drift | `check` (fix: `rebuild`) |
| duplicate id, broken edge, stale tags | - | `check` |

## 5. Quality gates (schema v6)

Structure alone is not enough, because a graph can be valid JSON and still be an unusable log dump.
`check` now fails on placement, not just on shape.

| Gate | Rule | Fix |
|---|---|---|
| `quality-auto-ratio` | active nodes tagged `auto` above 25% = FAIL, above 10% = WARN | `prune --days 30` |
| `quality-anchor-fanout` | one node targeted by above 60% of edges = FAIL, above 30% = WARN (min 10 edges, active nodes only) | anchor via `context <file>` |
| `quality-summary` | a `change:` or `verify:` log line without `nodes/<fitur>/{ID}.md` = FAIL | write one fact or add `--file` |
| `nodes-fresh` | detail file not under `nodes/<fitur>/<ID>.md` or archived/orphan = FAIL | `atlas rebuild` |
| `quality-index-stopwords` | junk keys such as `2>&1`, `\\|`, `&&`, `TASK-001` in `words_index` = FAIL | `atlas rebuild` |

`record` rejects log-line summaries like `change: <path> (+a/-b) edit via tool` and `verify: <cmd> passed` unless `--file` carries the detail.
The plugin no longer auto-records edits or bash, so nodes are written deliberately by the agent.

A corrupt shard makes `query`, `get`, `recent`, and `stat` skip it with a WARN, and `check` reports it.
Writes are serialized by a lock file, so concurrent AIs cannot lose each other's records.
Tuning: `ATLAS_MAX_SHARD=500` overrides the shard size.

## 6. Node types

| Type | Prefix | When |
|---|---|---|
| requirement | `REQ-` | a product requirement or user story |
| feature | `FEAT-` | a feature or capability |
| task | `TASK-` | significant work completed |
| bug | `BUG-` | bug found or fixed |
| decision | `DEC-` | important architecture or product decision |
| business | `BUS-` | current business state; archive old and `led_to` new for a business timeline |
| positive | `POS-` | what worked or a good pattern |
| negative | `NEG-` | what failed or a wrong step |
| edge | `EDGE-` | edge case discovered |
| pitfall | `PF-` | recurring trap |

## 7. Status

`active` (still relevant) · `done` / `fixed` (completed) · `open` (bug not fixed) · `archived` (no longer relevant; skip in startup scan)

## 8. Connection types

`fixes` · `caused` · `led_to` · `relates` · `blocks` · `depends` · `contradicts` · `example_of` · `implements` · `satisfies`

## 9. Classification: choose one type

- `business`: market, pricing, and value-proposition state.
- `decision`: a choice made, with its reason.
- `positive` or `negative`: what worked or what failed.
- `edge`: a boundary case worth remembering.
- `pitfall`: a trap to avoid, not just a failure.
- `requirement`, `feature`, `task`, `bug`: the standard dev backlog.

## 10. Node shape (inside shards)

```json
{
  "id": "BUG-001",
  "type": "bug",
  "status": "fixed",
  "date": "2026-08-09",
  "tags": ["seo", "router"],
  "summary": "One sentence: essence and why it matters.",
  "conn": [{ "id": "TASK-002", "type": "fixes" }]
}
```

## 11. Protocol

### 11.1 Before work

- Check whether `atlas/` exists; if not, run `atlas init` or let the plugin scaffold it.
- When the project has `AGENTS.md` or `CLAUDE.md`, run `atlas ingest` once.
  It turns rules, bans, and env into knowledge nodes (`NEG`, `DEC`) and reads `docs/**/*.md` plus root `*.md`.
- On a new or large project with no map, run `atlas scan` to map repo structure by code-walk, not guesswork.
  Markdown docs get their heading into the node summary.
- Run `atlas query "<topic from the task>"` and read the relevant nodes.
- When a flow or insight is unclear, ask the user before recording a node; never guess a fact.
- Follow `conn` only when needed.

### 11.2 After significant work

Record a node in the same change that did the work, with at least one node per significant work.

- Run `atlas record --type <type> --status <status> --tags a,b --summary "≤140 chars" --conn "ID:type,..."`.
- Add `--file nodes/<fitur>/{ID}.md` when detail exceeds the summary and keep it at 200 lines or fewer; `nodes-fresh` in `check` fails when a detail file sits flat or belongs to an archived node.
  A summary longer than 140 chars is auto-truncated and the full text moves to `nodes/<fitur>/{ID}.md`, so nothing is lost.
- A decision or architecture choice becomes a `decision` node, and a bug found becomes a `bug` node.
- When business changes, archive the old `BUS-` node and record the new one with `--conn "old:led_to"`.
- The CLI keeps shards, `tags_index`, and auto-IDs in sync, and `atlas check` verifies the result.

### 11.3 PO behavior

- Before proposing a feature or change, run `atlas query` on the topic.
  Never re-propose what a `NEG-` or `DEC-` node already settled.
- When a requirement ships, record a `TASK-` node with `--conn "REQ-001:implements"` so the chain stays readable.

### 11.4 Business tracking

- Record current business state as a `BUS-` node with `--tags biz,model` and status `active`: pricing, margin, segments, KPIs, partnerships.
- When business changes, run `atlas update BUS-xxx --status archived` and record the new state with `--conn "BUS-xxx:led_to"`.
  The `led_to` chain is the business timeline, and `atlas query "biz" --tags biz` or `atlas recent` shows when and why it changed.
- Keep a detail file (`--file nodes/<fitur>/BUS-xxx.md`, 200 lines or fewer) for numbers that exceed the summary, and link to source documents inside it.

## 12. Install

```bash
  # scaffold the graph in any project
ATLAS=$(command -v atlas || echo "$HOME/.config/opencode/skills/atlas-owner/scripts/atlas.mjs")
node "$ATLAS" init /path/to/project
  # verify integrity + limits
node "$ATLAS" check /path/to/project
```

With the atlas-owner **plugin** installed, `atlas/` scaffolds automatically on project load and `atlas/PROTOCOL.md` is injected into project instructions, so no manual init is needed.

When the project has a legacy `memory/` graph, the plugin leaves it untouched and skips PROTOCOL injection even if `atlas/` is also present.

## 13. MCP server tools

The MCP server exposes the same commands as in-process tools, including `atlas_query`, `atlas_get`, `atlas_record`, and `atlas_check`.
One persistent node process avoids per-call spawn, at about 1 ms per call versus about 50 ms through the CLI.
Install with one command:

```bash
atlas setup   # registers MCP server + plugin in ~/.config/opencode/opencode.json
```

Or add this manually to `opencode.json`:

```json
{
  "mcp": {
    "atlas": {
      "type": "local",
      "command": ["node", "<atlas-owner>/plugin/mcp-server.js"],
      "enabled": true
    }
  }
}
```

Plugin and MCP work together: the plugin scaffolds and injects PROTOCOL, and MCP is what the agent calls during work.
Both read and write the same `atlas/` graph.

## 14. Sharing and distribution

The whole repo (`skill/` and `plugin/`) is portable and has zero dependencies.
Copy it to another machine, or publish it as a git repo or npm package.
`node` ships with the runtime.
