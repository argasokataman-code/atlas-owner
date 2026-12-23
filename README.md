# Atlas Owner: Product Owner Graph Memory

Persistent graph memory for any project and any AI.
The AI remembers requirements, features, decisions, bugs, tasks, and gotchas like a real Product Owner across sessions.
The graph is modular and auto-sharded, and the CLI-first design scales to 10k+ nodes without eating the token budget.

## 1. Why it doesn't blow up tokens

- Nodes live in **auto-split shards** (`index.{n}.json`, 300 nodes each).
  There is no giant single file and no re-parse of everything per query.
- The AI **never reads raw JSON**.
  It talks through the CLI (`query`/`get`), which reads files internally and returns only the matches.
  Context cost equals the answer size, not the memory size.
- **Enforced limits** keep the graph lean: summary ≤ 140 chars, detail files ≤ 200 lines, shard ≤ 300 nodes, no orphan nodes, and tags in sync.
  `atlas check` verifies all of them.
- **Structured query** by tags and keywords returns short one-line nodes (~30-90 tokens), not the whole graph.

## 2. Performance

Measured on a graph of 300+ nodes, Apple Silicon, node v24.

| Operation | CLI (node spawn) | MCP in-process | Speedup |
|---|---|---|---|
| `query` | ~54 ms/call | ~1.0 ms | ~54× |
| `get` | ~51 ms/call | ~0.8 ms | ~64× |
| `record` | ~55 ms/call | ~2.0 ms | ~28× |
| `scan` (100 paths) | ~70 ms | ~3 ms | ~20× |

Per-call output: `query` ~89 tokens, `get` ~42 tokens, `recent` ~100 tokens, `stat` ~31 tokens at 5000 nodes and 17 shards.

MCP is fast because the CLI spawns a fresh node process per call, and startup dominates at ~50 ms.
The MCP server keeps one persistent node process and runs every command in-process.
That is the difference between calling a REST API and calling a local function.

## 3. The three interfaces

| Interface | Use when | Latency |
|---|---|---|
| **CLI** (`atlas.mjs`) | scripts, cron, one-off shell | ~50 ms/call |
| **Plugin** (`plugin/index.js`) | auto-scaffold `atlas/` and inject PROTOCOL on project load | - |
| **MCP** (`plugin/mcp-server.js`) | agent tools inside opencode | ~1 ms/call |

The plugin is passive: it runs setup and injects instructions.
The CLI and MCP are active and read or write the graph.
Plugin and MCP run together, and both read and write the same `atlas/` folder.

## 4. What you get

| Path | Purpose |
|---|---|
| `skill/SKILL.md` | opencode skill with PO behavior and protocol |
| `skill/scripts/atlas.mjs` | CLI for `init`, `record`, `query`, `get`, `update`, `scan`, and the rest |
| `plugin/index.js` | opencode enforce plugin with auto-init and protocol injection |
| `plugin/mcp-server.js` | MCP server exposing the same commands as in-process tools |

Installed into a project, it creates this layout:

| Path under `atlas/` | Purpose |
|---|---|
| `manifest.json` | `schema_version`, `active_shard`, `node_count`, `seed_id`, `next_seq`, `path_features` |
| `index.{n}.json` | node shards (auto-split) |
| `id_map.json` | id to shard map (O(1) get, dup/conn checks) |
| `tags_index.json` | tag to `[{id, shard}]` map |
| `words_index.json` | word to `[{id, shard}]` map (query hint) |
| `symbol_index.json` | symbol to `[{id, shard}]` map (`scan --symbols`) |
| `features/<fitur>/*.md` | per-feature node groupings |
| `nodes/<fitur>/{ID}.md` | optional per-node detail, grouped by the same feature folder as `features/` (flat `nodes/{ID}.md` still read, migrated by `rebuild`) |
| `PROTOCOL.md` | always-in-context protocol |
| `rules.md` | node and edge format rules |

## 5. Install

### 5.1 npm (recommended)

```bash
npm install -g atlas-owner
```

This installs the CLI to PATH.
One command wires up opencode with the MCP server and the enforce plugin:

```bash
atlas setup
  # restart opencode — atlas_query/atlas_get/... appear as MCP tools
```

Or wire it manually.
The plugin and MCP server live inside the package, so point opencode at the installed paths instead of a repo clone.

```bash
npm root -g     # e.g. /opt/homebrew/lib/node_modules
```

```json
{
  "plugin": ["/opt/homebrew/lib/node_modules/atlas-owner/plugin/index.js"],
  "mcp": {
    "atlas": {
      "type": "local",
      "command": ["node", "/opt/homebrew/lib/node_modules/atlas-owner/plugin/mcp-server.js"],
      "enabled": true
    }
  }
}
```

### 5.2 Skill (instructions)

```bash
mkdir -p ~/.config/opencode/skills
ln -s "$PWD/skill" ~/.config/opencode/skills/atlas-owner
  # or copy: cp -R skill ~/.config/opencode/skills/atlas-owner
```

### 5.3 Plugin (enforce and auto-scaffold)

Add this to `~/.config/opencode/opencode.json` or a project `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["/abs/path/to/atlas-owner/plugin/index.js"]
}
```

On project load the plugin does five things:

- scaffolds `atlas/` automatically if neither `atlas/` nor a legacy `memory/` exists;
- injects `atlas/PROTOCOL.md` into project instructions so the protocol is always in context, skipped when a legacy `memory/` exists;
- repairs a lost `PROTOCOL.md` when `atlas/` exists;
- never touches legacy `memory/` folders;
- never scaffolds into `$HOME`.

### 5.4 MCP (fast in-memory tools)

The MCP server exposes the same commands as the CLI, but as MCP tools: `atlas_query`, `atlas_get`, `atlas_record`, `atlas_scan`, and others.
Add this to `opencode.json`, or just run atlas setup:

```json
{
  "mcp": {
    "atlas": {
      "type": "local",
      "command": ["node", "/abs/path/to/atlas-owner/plugin/mcp-server.js"],
      "enabled": true
    }
  }
}
```

MCP tools: `atlas_query`, `atlas_get`, `atlas_recent`, `atlas_stat`, `atlas_scan`, `atlas_record`, `atlas_update`, `atlas_check`.

### 5.5 CLI (any project)

```bash
alias atlas='node /abs/path/to/atlas-owner/skill/scripts/atlas.mjs'
atlas init /path/to/project
atlas record --id BUG-001 --type bug --status fixed --tags seo,router --summary "hreflang duplikat" --conn "DEC-003:fixes" --loc file:line --commit abc1234 /path/to/project
atlas query "hreflang" --limit 5 /path/to/project
atlas recent /path/to/project
atlas stat /path/to/project
atlas get BUG-001 /path/to/project
atlas context src/routes.js /path/to/project      # infer feature from file, list nodes
atlas feature seo --paths src/routes,src/meta /path/to/project  # map path-prefix -> feature
atlas update BUG-001 --status archived /path/to/project
atlas update --filter "type=task&status=done&tags=auto" --dry-run /path/to/project  # bulk
atlas prune --days 30 --dry-run /path/to/project  # archive old/done/auto noise
atlas migrate /path/to/project                    # schema auto-migrate + backup
atlas edit BUG-001 /path/to/project               # open detail file in $EDITOR
atlas cluster /path/to/project                    # group active nodes by topic
atlas export --stats /path/to/project             # dump graph / counts by type
atlas verify /path/to/project                     # check + dangling-conn integrity
atlas scan /path/to/project --symbols             # map repo structure (code-walk, idempotent)
atlas scan /path/to/project --target src --depth 3   # deeper map of one subtree
atlas rebuild /path/to/project
atlas check /path/to/project
```

## 6. Commands

| Command | What it does |
|---|---|
| `init` | scaffold `atlas/` (manifest, shards, indexes, PROTOCOL) |
| `ingest` | read AGENTS.md/CLAUDE.md + `docs/**/*.md` + root `*.md` → knowledge nodes (rules→`NEG`, env→`DEC`) |
| `record` | add a node (`--id` optional, auto `{PREFIX}-{NNN}`; `--file`, `--loc file:line`, `--commit hash`) |
| `query` | search by keywords + `--tags` + `--limit` (default 5, max 20); `--compact`, `--all`, `--since N`, `--feature F`, `--features` |
| `get ID` | show one node (plus `nodes/<fitur>/{ID}.md` if present) |
| `context <file>` | infer feature from a file path, list its nodes (top 10) |
| `feature <nama>` | map path-prefix → feature (`--paths a,b` or `--remove-path p`) |
| `update ID` or `--filter F` | change `--status` / `--summary` / `--tags` (bulk by filter, `--dry-run`) |
| `delete ID` or `--filter F` | remove a node (`--force` strips incoming edges too; `--dry-run`) |
| `prune` | archive old done tasks + any node tagged `auto` (`--days N` default 90, `--dry-run`, `--force`) |
| `migrate` | run pending schema migrations (auto on load; v1→v6, backup `atlas-backup-*`) |
| `edit ID` | open node detail file in `$EDITOR` (creates `nodes/<fitur>/{ID}.md` if absent) |
| `recent` | newest nodes by timestamp (`--limit`, default 10) |
| `stat` | one-line counts by type/status |
| `scan` | code-walk the repo → feature/task nodes (`--target`, `--depth`, `--symbols`; idempotent) |
| `cluster` | group active nodes by topic (count + first 5 ids) |
| `export` | dump full graph as JSON (backup / portability; `--file`, `--stats` for counts) |
| `rebuild` | rebuild `id_map.json` + `tags_index.json` + `words_index.json` + `features/` (fix drift; `features/` is derived from active nodes) |
| `verify` | check + connector-integrity (dangling conn refs; exit 1 if any) |
| `check` | integrity + limits + quality gate (v6: active auto ratio >25% FAIL / >10% WARN, anchor fanout >60% FAIL / >30% WARN, junk summary, index hygiene, `features-fresh`; `--strict` counts WARN as FAIL) |

`--id` is optional and auto-generated as `{PREFIX}-{NNN}` from `--type`.
The first node is the graph seed and may omit `--conn`; later nodes need at least one edge.
IDs must match `{PREFIX}-{NNN}`, which doubles as a path-traversal guard.

Tuning shard size: `ATLAS_MAX_SHARD=500 atlas record ...`

## 7. Node types and classification

requirement · feature · task · bug · decision · business · positive · negative · edge · pitfall

| Type | Prefix | Use for |
|---|---|---|
| requirement | `REQ-` | product requirement / user story |
| feature | `FEAT-` | feature or capability |
| task | `TASK-` | significant work completed |
| bug | `BUG-` | bug found or fixed |
| decision | `DEC-` | architecture/product choice (with reason) |
| business | `BUS-` | market/pricing/value-proposition state |
| positive | `POS-` | what worked |
| negative | `NEG-` | what failed |
| edge | `EDGE-` | boundary case worth remembering |
| pitfall | `PF-` | trap to avoid (not just a failure) |

The AI picks the type against these criteria and asks the user when a flow or insight is unclear.

`business` (`BUS-`) tracks the product's business state.
When the business changes, run `atlas update BUS-xxx --status archived` and record the new state with `--conn "BUS-xxx:led_to"`.
The `led_to` chain is a queryable business timeline: when it changed, from what to what, and why.

## 8. Edge (conn) types

fixes · caused · led_to · relates · blocks · depends · contradicts · example_of · implements · satisfies

## 9. Status

`active` (still relevant) · `done` / `fixed` (completed) · `open` (bug not fixed) · `archived` (no longer relevant)

## 10. Agent workflow

```mermaid
flowchart TD
    A["Project load: plugin scaffolds atlas/ and injects PROTOCOL"] --> B["New large repo? atlas scan maps structure"]
    B --> C["Before a task: atlas query with tags"]
    C --> D["During work: atlas record with type, status, summary, conn"]
    D --> E["Business changed? archive old BUS node with led_to"]
    E --> F["Integrity check: atlas check"]
```

Rule enforced by the skill and PROTOCOL: never re-propose what a `NEG-` or `DEC-` node already settled.
Query before proposing.

## 11. Enforced limits

| Limit | Value | Enforced by |
|---|---|---|
| summary | ≤ 140 chars | `record` + `check` |
| node detail file | ≤ 200 lines | `record --file` + `check` |
| nodes per shard | ≤ 300 | auto-split on `record`, checked |
| conn | ≥ 1 edge (except seed) | `record` + `check` |
| conn | no self-loop / duplicate | `record` + `check` |
| id | `{PREFIX}-{NNN}` format | `record` + `get` + `check` |
| id_map / tags_index / node_count | no drift | `check` (fix: `rebuild`) |
| duplicates / broken edges / stale tags | - | `check` |

Corrupt shards are skipped with a WARN by `query`, `get`, `recent`, and `stat`, and flagged by `check`.
Writes are serialized by a lock file, and stale locks are auto-stolen after 5 seconds, so concurrent AIs cannot lose each other's records.

## 12. Requirements

- Node ≥ 18 with zero runtime dependencies; standard library only.

## 13. Documentation gates

This repo's own documents follow [docs/STANDARD.md](docs/STANDARD.md).
A rule without a gate is decoration, so every rule in the standard names a gate from `scripts/docguard.mjs`.
The generated map lives in [docs/INDEX.md](docs/INDEX.md).

```bash
node scripts/docguard.mjs
node scripts/docindex.mjs --check
node scripts/rules-check.mjs
node selftest.mjs
```

## 14. License

MIT
