# Changelog

## [0.9.3] - 2026-12-23

- Node detail files live at `atlas/nodes/<fitur>/<ID>.md` (same feature slug as `features/`); flat `atlas/nodes/<ID>.md` is still read and migrated by `rebuild`.
- New gate `nodes-fresh` in `check`: flat detail files, duplicate ids, or files for archived/unknown nodes fail until `atlas rebuild`.
- `record --file`, summary overflow, `edit`, `get`, `delete`, `rebuild`, and `check` all resolve grouped and legacy flat detail paths.

## [0.9.2] - 2026-12-23

- `features/` is now a derived view of active nodes: `rebuildFeatures` rewrites `atlas/features/<fitur>/` (index.md, BUGS.md, EDGES.md, ISSUES.md) on `record`, `update`, `delete`, `prune`, `feature --paths`, and `rebuild`.
- New gate `features-fresh` in `check`: missing, stale, or extra files under `features/` fail until `atlas rebuild`.
- `featureName`/`featureSlug`: feature comes from path prefix mapping when present, else first non-`auto` tag, else first summary word; folder names are slugified.
- `scripts/smoke-features.mjs`: proves folder creation, archive/delete cleanup, and the features-fresh gate.
- Repo + titiplapak atlas graphs rebuilt so 100 percent of active nodes are grouped in feature folders.

## [0.9.1] - 2026-12-23

- CI workflow on Node 18, 20, 22, 24 (`.github/workflows/ci.yml`).
- Issue templates for bug reports and feature requests.
- `scripts/smoke-cli.mjs`: end-to-end CLI check (init, record, query, get, stat, check, junk summary rejection).
- PROTOCOL template fanout threshold corrected to 60 percent FAIL / 30 percent WARN.
- Repo atlas graph pruned: 46 auto noise tasks archived.
- `CONTRIBUTING.md` added.

## [0.9.0] - 2026-12-23

- Schema v6 quality gates in `check`: `quality-auto-ratio`, `quality-anchor-fanout`, `quality-summary`, `quality-index-stopwords`.
- `record` rejects log-line summaries (`change:` / `verify:`) unless `--file` carries the detail.
- `prune` archives any node tagged `auto`, regardless of sibling tags.
- Plugin no longer auto-records edits or bash; preflight context warning kept.
- `scan` anchors nodes to their parent directory node instead of one root anchor.
- `doctor` compares copies byte-for-byte against the running CLI and checks the live plugin.
- `setup` writes opencode v2 config shape (`plugins` + `mcp.servers`).
- Documentation standard installed: `scripts/docguard.mjs`, `docindex.mjs`, `rules-check.mjs`, `selftest.mjs`.
- Repo atlas graph migrated to schema v6 and pruned of auto noise.

## [0.8.0] - 2026-09-05

- v2 feature-complete: parser, bulk update/delete, prune, migrate, query perf, symbols, auto-record, features, cluster, MCP server.
