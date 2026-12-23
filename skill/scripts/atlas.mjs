#!/usr/bin/env node
// atlas — Product Owner graph memory CLI (modular, auto-shard).
//
// Commands:
//   atlas init [dir]                     scaffold atlas/
//   atlas record --id X --type T --status S --tags a,b --summary "..." [--conn "ID:type,..."] [--file path.md] [--loc file:line] [--commit hash] [dir]
//   atlas query "keywords" [--tags a,b] [--limit N] [--all] [--compact] [--since N] [--feature F] [dir]
//   atlas feature <name> [--paths a,b] [--remove-path p] [dir]   maintain path-prefix -> feature map
//   atlas context <filepath> [dir]      preflight: infer feature from a path, list its nodes (open first)
//   atlas get ID [dir]
//   atlas recent [--limit N] [dir]       newest nodes
//   atlas stat [dir]                     one-line counts by type/status
//   atlas rebuild [dir]                  rebuild id_map.json + tags_index.json + words_index.json
//   atlas scan [dir] [--target X] [--depth N] [--symbols]   map repo structure as feature/task nodes
//   atlas check [dir]
//
// Structure (modular on purpose):
//   atlas/manifest.json       small meta: active_shard, node_count, updated
//   atlas/index.{n}.json      node shards, auto-split at MAX_NODES_PER_SHARD
//   atlas/id_map.json         id -> shard (O(1) get, dup/conn checks)
//   atlas/tags_index.json     tag -> [{id, shard}] (legacy: plain id strings)
//   atlas/words_index.json    word -> [{id, shard}] (query candidate hint)
//   atlas/nodes/{ID}.md       optional detail, MAX_MD_LINES enforced
//   atlas/PROTOCOL.md         always-in-context retrieval rules
//
// Token rule: AI must call `atlas query/get`, never read atlas/*.json raw.
import { open, mkdir, readFile, writeFile, readdir, rm, stat as statFile } from 'node:fs/promises'
import { existsSync, readFileSync, realpathSync, cpSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve, sep, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Single source of truth for the CLI version. Keep in sync with
// package.json — the preversion script updates it on `npm version`.
const VERSION = '0.9.2'

// Data-schema version, separate from the package VERSION. Bump when the
// atlas/ JSON structure changes; MIGRATIONS carry the upgrade steps.
export const SCHEMA_VERSION = 6

// Ordered migration steps, each applied once when manifest.schema_version
// (or legacy .version) is < mig.from. Additive + idempotent: re-running a
// migration is a no-op because loadManifest gates on schema_version.
const MIGRATIONS = [
  {
    from: 1,
    to: 2,
    // v1 -> v2: stamp schema_version + migrated_at, ensure nodes/ exists.
    // Additive only — no data touched, no folders pre-created (that's M6/M9).
    up: async (dir, manifest) => {
      await mkdir(join(dir, 'nodes'), { recursive: true })
      manifest.path_features = manifest.path_features || {}
      manifest.schema_version = 2
      manifest.migrated_at = today()
    },
  },
  {
    from: 2,
    to: 3,
    // v2 -> v3: create empty words_index.json + backfill next_seq from ids.
    // words_index stays {} until `atlas rebuild` populates it; query treats an
    // empty index as inactive (falls back to allNodes), so partial data never
    // regresses. next_seq = max numeric suffix across all ids, single scan.
    up: async (dir, manifest) => {
      const f = join(dir, 'words_index.json')
      if (!existsSync(f)) await writeFile(f, '{}' + '\n')
      let max = 0
      for (let n = 0; n <= (manifest.active_shard ?? 0); n++) {
        const s = await loadShard(dir, n)
        if (s.corrupt) continue
        for (const node of s.nodes) {
          if (!node || !node.id) continue
          const num = parseInt(node.id.slice(node.id.lastIndexOf('-') + 1), 10)
          if (!Number.isNaN(num) && num > max) max = num
        }
      }
      manifest.next_seq = max
      manifest.schema_version = 3
    },
  },
  {
    from: 3,
    to: 4,
    // v3 -> v4: create empty symbol_index.json (repo-aware lookup). Additive +
    // idempotent: if already present (e.g. via scan --symbols) leave it alone.
    up: async (dir, manifest) => {
      const f = join(dir, 'symbol_index.json')
      if (!existsSync(f)) await writeFile(f, '{}\n')
      manifest.schema_version = 4
    },
  },
  {
    from: 4,
    to: 5,
    // v4 -> v5: create features/ placeholder for per-feature case files
    // (M6a). Additive + idempotent. path_features mapping is optional — it is
    // created lazily by `atlas feature`, so don't force it here.
    up: async (dir, manifest) => {
      await mkdir(join(dir, 'features'), { recursive: true })
      manifest.schema_version = 5
    },
  },
  {
    from: 5,
    to: 6,
    // v5 -> v6: quality hygiene. Drop duplicated conn[].raw (the edge is
    // {id,type}; raw was a copy of the CLI argument) and rebuild words_index
    // with the clean tokenizer (no stopwords/short tokens/auto nodes).
    up: async (dir, manifest) => {
      for (let n = 0; n <= (manifest.active_shard ?? 0); n++) {
        const s = await loadShard(dir, n)
        if (s.corrupt) continue
        let dirty = false
        for (const node of s.nodes) {
          for (const c of node.conn || []) {
            if (c && 'raw' in c) { delete c.raw; dirty = true }
          }
        }
        if (dirty) await writeFile(join(dir, `index.${n}.json`), JSON.stringify(s, null, 2) + '\n')
      }
      const idMap = (await loadIdMap(dir)) || {}
      await rebuildWordsIndex(dir, manifest, idMap)
      manifest.schema_version = 6
    },
  },
]

const TYPES = ['requirement', 'feature', 'task', 'bug', 'decision', 'business', 'positive', 'negative', 'edge', 'pitfall']
const CONN_TYPES = ['fixes', 'caused', 'led_to', 'relates', 'blocks', 'depends', 'contradicts', 'example_of', 'implements', 'satisfies']
const STATUSES = ['active', 'done', 'fixed', 'open', 'archived']
const PREFIX = { requirement: 'REQ', feature: 'FEAT', task: 'TASK', bug: 'BUG', decision: 'DEC', business: 'BUS', positive: 'POS', negative: 'NEG', edge: 'EDGE', pitfall: 'PF' }

export const LIMITS = {
  MAX_NODES_PER_SHARD: Number(process.env.ATLAS_MAX_SHARD) || 300,
  MAX_SUMMARY_CHARS: 140,
  MAX_MD_LINES: 200,
  // Quality gates (schema v6): shape alone is not enough, placement matters.
  QUALITY_AUTO_WARN: 0.10,      // active nodes tagged auto > 10% -> WARN
  QUALITY_AUTO_FAIL: 0.25,      // active nodes tagged auto > 25% -> FAIL
  QUALITY_FANOUT_FAIL: 0.60,    // one node targeted by > 60% of edges -> FAIL (star graph)
  QUALITY_FANOUT_WARN: 0.30,    // > 30% = WARN (hub is broad, review anchoring)
  MAX_SUMMARY_WORDS: 25,        // a summary is one short sentence, not a log line
}

// Summary shapes that carry no fact: auto-record debris and command echoes.
// `check` fails on them unless a nodes/{ID}.md detail file holds the content.
const JUNK_SUMMARY_RE = /^(change|verify|verify:)\s|^change: |^verify: |edit via tool/i

// words_index hygiene: tokens too short or structural carry no retrieval value
// and only bloat the index (2>&1, |, &&, cd, ok, ...).
const WORD_MIN_LEN = 3
const WORD_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'onto', 'are', 'was',
  'were', 'has', 'have', 'had', 'not', 'but', 'via', 'per', 'its', 'his', 'her',
  'our', 'you', 'your', 'can', 'will', 'all', 'use', 'used', 'using', 'when', 'then',
  'than', 'also', 'only', 'more', 'most', 'some', 'any', 'each',
])

// IDs are {PREFIX}-{NNN}; the strict shape doubles as a path-traversal guard.
const ID_RE = /^[A-Z]{2,}-\d{3,}$/
const isValidId = (id) => typeof id === 'string' && ID_RE.test(id)

// ponytail: duplicated with plugin/index.js PROTOCOL. Keep in sync.
const PROTOCOL = `# Atlas Protocol

Graph memory for Product Owner behavior. Read before work, follow after work.

## Skill — load otomatis
Kalau skill "atlas-owner" tersedia, load dulu (skill({ name: "atlas-owner" }))
sebelum pakai atlas — itu berisi aturan lengkap PO behavior + protocol.

## Pertama kali di project — scan dulu
Kalau atlas/ baru dibuat (atau query kosong), jalankan scan sekali buat peta
struktur repo, baru kerja:
node <atlas> scan [--depth 2] [--symbols]

## Retrieval — pakai MCP tools kalau ada (atlas_query/atlas_get/...), selain itu CLI:
node <atlas> query "keywords" [--tags a,b] [--limit N] [--compact] [--all] [--since N] [--feature F] [--features]
node <atlas> recent [--limit 10]    # node terbaru
node <atlas> get ID
node <atlas> context <filepath>     # infer feature from file, list nodes
node <atlas> feature <nama> --paths a,b,c   # map path-prefix -> feature
node <atlas> cluster                # group active nodes by topic
# <atlas> diisi path absolut ke atlas.mjs oleh installer — jangan diganti manual.

## Record — tiap kerja signifikan, langsung di command yang sama.
node <atlas> record --id TASK-003 --type task --status done --tags a,b --summary "max 140 char" --conn "BUG-001:fixes,DEC-002:led_to" [--loc file:line] [--commit hash]
node <atlas> record --id REQ-001 --type requirement --status active --tags core --summary "..." --conn "FEAT-001:relates" --file nodes/REQ-001.md

## Auto-record minimal — WAJIB setelah kerja signifikan
Selesai implement/analisa/fix? Record MINIMAL 1 node di command yang sama.
Kerja besar (banyak file)? Pecah jadi beberapa node per fitur/keputusan.
Keputusan arsitektur/kerangka -> type decision. Ketemu bug -> bug.
Bisnis berubah -> business + archive yang lama (led_to chain).
Ragu antara 2 tipe -> tanya user, jangan nebak.
Plugin TIDAK auto-record edit/bash lagi (itu sumber 85-87% noise). Node ditulis
oleh agent/user secara sadar. Ancor lewat \`atlas context <file>\` — jangan
menempel ke \`Object.keys(id_map)[0]\`.

## Summary — satu fakta, bukan log
\`--summary\` wajib satu kalimat yang berdiri sendiri (<= 140 char, <= 25 kata):
apa berubah dan kenapa. Pola \`change: <path> (+a/-b) — edit via tool\` dan
\`verify: <cmd> passed\` DITOLAK \`record\`. Kalau detail panjang: \`--file nodes/{ID}.md\`.

## Bisnis — Atlas paham produknya juga. Track perubahan bisnis.
node <atlas> record --id BUS-001 --type business --status active --tags biz,model --summary "keadaan bisnis sekarang" --conn "DEC-002:relates"
# bisnis berubah? archive yang lama, record yang baru (chain led_to = timeline)
node <atlas> update BUS-001 --status archived
node <atlas> record --id BUS-002 --type business --status active --tags biz,model --summary "keadaan baru" --conn "BUS-001:led_to"

## Maintenance — bulk, prune, schema
node <atlas> update|delete --filter "type=task&status=done&tags=auto" [--dry-run]  # bulk by filter
node <atlas> prune [--days N] [--dry-run] [--force]    # archive old/done/auto noise
node <atlas> migrate | edit ID | rebuild | export --stats | verify   # schema / edit / dump / integrity

## Limits + quality gates (dienforce oleh check)
- summary <= 140 chars (auto-truncate ke nodes/{ID}.md kalau lebih panjang — gak ada yang hilang)
- node detail file <= 200 lines
- 1 shard <= 300 nodes (auto-split saat record)
- >= 1 conn per node. No orphan.
- quality-auto-ratio: node #auto aktif > 25% = FAIL (> 10% = WARN)
- quality-anchor-fanout: 1 node jadi target > 60% edge = FAIL (> 30% = WARN)
- quality-summary: summary log-line tanpa nodes/{ID}.md = FAIL
- quality-index-stopwords: key sampah di words_index = FAIL (fix: atlas rebuild)
- features-fresh: atlas/features/<fitur>/*.md = proyeksi node aktif (auto ditulis ulang tiap record/update/delete/prune); basi/ada node archived = FAIL (fix: atlas rebuild)
- nodes-fresh: detail file di atlas/nodes/<fitur>/<ID>.md ikut folder fitur yang sama; file archived/yatim = FAIL (fix: atlas rebuild)

## PO behavior
Never re-propose what a NEG- or DEC- node already settled. Check the graph
via \`atlas query\` before proposing requirements, features, or changes.
Uncertain about a flow or insight (business OR technical)? Ask the user
before recording a node. Never guess a fact.
`

const RULES = `# Atlas Rules

- Every fact = one node. No orphan nodes: each node has >= 1 conn edge.
- Modular: nodes live in index.{n}.json shards (auto-split at ${LIMITS.MAX_NODES_PER_SHARD} default; ATLAS_MAX_SHARD overrides). id_map.json maps id -> shard; tags_index.json maps tag -> [{id, shard}]; words_index.json maps word -> [{id, shard}].
- Never read atlas/*.json raw. Use the CLI: query, recent, get, record, update.
- summary <= ${LIMITS.MAX_SUMMARY_CHARS} chars. node files <= ${LIMITS.MAX_MD_LINES} lines.
- Quality: no \`change:\`/\`verify:\` log-line summaries, no single-anchor fanout, #auto <= 25% of active nodes.
- Anchor auto/agent nodes via \`atlas context <file>\`, never id_map[0].
- \`atlas/features/<fitur>/\` is derived: rebuilt from active nodes on every mutation; never hand-edit, run \`atlas rebuild\` if \`check\` reports \`features-fresh\`.
- Detail files live at \`atlas/nodes/<fitur>/<ID>.md\` (same feature slug as features/); flat \`atlas/nodes/<ID>.md\` is legacy and migrated by \`atlas rebuild\`.

## Types: ${TYPES.join(', ')}
## Status: ${STATUSES.join(', ')}
## Connections: ${CONN_TYPES.join(', ')}

## Classification — choose one type:
- business: market/pricing/value-proposition state
- decision: a choice made (with reason)
- positive/negative: what worked / what failed
- edge: boundary case worth remembering
- pitfall: a trap to avoid (not just a failure)
- requirement/feature/task/bug: standard dev backlog
`

const README = `# Atlas — Product Owner Graph Memory

- manifest.json + index.{n}.json (shards) + id_map.json + tags_index.json + words_index.json + nodes/*.md
- Read via CLI (query/recent/get/record), never raw JSON.
- Record every significant requirement, feature, decision, bug, task, gotcha.
`

const usage = () => `Usage:
  atlas setup|init|ingest|record|query|get|update|delete|edit|recent|stat|scan|export|cluster|feature|context|verify|rebuild|migrate|prune|check [dir]

Commands:
  setup       auto-install MCP + plugin ke opencode config (global)
  init        scaffold atlas/
  ingest      read AGENTS.md + docs/**/*.md + root *.md -> knowledge nodes
  record      add node (--id --type --status --tags --summary --conn [--file] [--loc] [--commit])
  query       search ("keywords" [--tags a,b] [--limit N] [--all] [--compact] [--since N] [--feature F] [--features] [file:path])
  feature     map path-prefix -> feature (--paths a,b | --remove-path p)
  context     infer feature from file path; list its nodes, open first (top 10)
  get ID      show node
  update ID|--filter F  change node(s) (--status/--summary/--tags [--dry-run])
  delete ID|--filter F  remove node(s) (--force for referenced; --dry-run)
  prune       archive old/done/auto noise (--days N default 90; --dry-run; --force)
  edit ID      open node detail file in $EDITOR (creates nodes/{ID}.md if absent)
  --filter F  AND of key=val (& separated): type,status,tags,id,prefix
  recent      newest nodes (--limit N, default 10)
  export      dump full graph as JSON (stdout or --file path; --stats for counts by type/status)
  cluster     group active nodes by topic (count + first 5 node ids)
  stat        one-line counts by type/status
  scan        map repo structure (--target path, --depth N, --symbols; code-walk, idempotent)
  rebuild     rebuild id_map.json + tags_index.json + words_index.json (fixes drift)
  migrate     run pending schema migrations (+ backup)
  doctor      check installed versions across npm/global/skill/MCP
  check       verify integrity + limits
  verify      check + connector-integrity (dangling conn refs; exit 1 if any)`

const fail = (msg) => { console.error(msg); process.exitCode = 1 }

function today() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function nowTime() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function tryParseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

// Flags that take no value: their presence alone is the signal. Without this a
// trailing positional (the atlas dir, e.g. `--dry-run atv2`) would be swallowed
// as the flag's value and the dir lost.
const NO_VALUE_FLAGS = new Set(['force', 'dry-run', 'all', 'compact', 'symbols', 'stats', 'features', 'strict'])

function parseArgs(argv) {
  const args = argv.slice(2)
  const cmd = args[0]
  const opts = {}
  const positional = []
  for (let i = 1; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const key = eq !== -1 ? a.slice(2, eq) : a.slice(2)
      if (NO_VALUE_FLAGS.has(key)) { opts[key] = true; continue }
      if (eq !== -1) {
        // --flag=value: supports values that start with '--' (e.g. --summary "--x")
        // and empty values (--flag=)
        opts[key] = a.slice(eq + 1)
        continue
      }
      const next = args[i + 1]
      const val = next !== undefined && !next.startsWith('--') ? args[++i] : ''
      opts[key] = val
    } else {
      positional.push(a)
    }
  }
  return { cmd, opts, positional }
}

const atlasDir = (p) => join(resolve(p), 'atlas')

// Resolve a node file path. Project-relative first (so a file inside the
// project wins over a same-named file in CWD), then atlas-relative, then cwd.
function resolveNodeFile(dir, p) {
  const cands = [join(dirname(dir), p), join(dir, p), resolve(p)]
  return cands.find((c) => existsSync(c)) ?? null
}

// Last positional that exists on disk is treated as the target directory.
// Otherwise default to "." and treat all positionals as the command payload.
function splitPos(positional) {
  let dirArg = '.'
  const rest = [...positional]
  // A lone positional that is an existing directory is the atlas target (e.g.
  // `atlas update --filter X atv2`), not a payload id.
  if (rest.length === 1 && existsSync(resolve(rest[0]))) dirArg = rest.pop()
  else if (rest.length > 1 && existsSync(resolve(rest[rest.length - 1]))) dirArg = rest.pop()
  return { dirArg, rest }
}

// Resolve the effective data-schema version of a manifest. schema_version
// wins; else legacy .version (v1); else a manifest carrying node_count/seed_id
// is legacy v1; else assume v1 (safe, migrations are additive).
function schemaOf(m) {
  if (typeof m.schema_version === 'number') return m.schema_version
  if (typeof m.version === 'number') return m.version
  if (m.node_count !== undefined || m.seed_id !== undefined) return 1
  return 1
}

// Snapshot the whole atlas/ dir before any migration runs. Only called when a
// migration actually executes (never on a plain load). Node 18 has fs.cpSync.
async function backupAtlas(dir) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = join(dirname(dir), `atlas-backup-${ts}`)
  cpSync(dir, dest, { recursive: true })
  console.log(`backup: ${dest}`)
}

// Run all pending migrations on a manifest. Must be called under the lock.
// Additive + idempotent: if already at SCHEMA_VERSION, no-op (no backup).
async function applyMigrations(dir, m) {
  const from = schemaOf(m)
  if (from >= SCHEMA_VERSION) return { from, to: from, applied: false }
  await backupAtlas(dir)
  let cur = from
  for (const mig of MIGRATIONS) {
    if (cur !== mig.from) continue
    await mig.up(dir, m)
    cur = mig.to
  }
  m.schema_version = SCHEMA_VERSION
  if (!m.migrated_at) m.migrated_at = today()
  delete m.version // legacy field, cleaned after migration (idempotent)
  await saveManifest(dir, m)
  return { from, to: cur, applied: true }
}

async function loadManifest(dir) {
  const f = join(dir, 'manifest.json')
  if (!existsSync(f)) return null
  const m = tryParseJson(await readFile(f, 'utf8'))
  if (!m || typeof m !== 'object') return null
  const schema = schemaOf(m)
  if (schema > SCHEMA_VERSION) {
    console.warn(`atlas schema ${schema} is newer than this CLI (${SCHEMA_VERSION}) — data may be from a newer version`)
    return m
  }
  if (schema < SCHEMA_VERSION) {
    // Migrate under the lock to avoid concurrent write. If already locked
    // (e.g. called from inside withLock), migrate directly — no re-lock.
    if (_locked) { await applyMigrations(dir, m); return m }
    return await withLock(dir, async () => {
      const mm = tryParseJson(await readFile(f, 'utf8'))
      if (!mm || typeof mm !== 'object') return m
      await applyMigrations(dir, mm)
      return mm
    })
  }
  return m
}

async function saveManifest(dir, m) {
  m.updated = today()
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n')
}

async function loadTags(dir) {
  const f = join(dir, 'tags_index.json')
  if (!existsSync(f)) return {}
  return tryParseJson(await readFile(f, 'utf8')) || {}
}

async function saveTags(dir, tags) {
  await writeFile(join(dir, 'tags_index.json'), JSON.stringify(tags, null, 2) + '\n')
}

// Words index: word -> [{id, shard}]. Missing file returns null (query falls
// back to allNodes); an empty {} means "not rebuilt yet" (inactive).
async function loadWordsIndex(dir) {
  const f = join(dir, 'words_index.json')
  if (!existsSync(f)) return null
  return tryParseJson(await readFile(f, 'utf8')) || {}
}

async function saveWordsIndex(dir, index) {
  await writeFile(join(dir, 'words_index.json'), JSON.stringify(index, null, 2) + '\n')
}

// shard entry: { shard, nodes, corrupt? }
async function loadShard(dir, n) {
  const f = join(dir, `index.${n}.json`)
  if (!existsSync(f)) return { shard: n, nodes: [] }
  const data = tryParseJson(await readFile(f, 'utf8'))
  if (!data || !Array.isArray(data.nodes)) return { shard: n, nodes: [], corrupt: f }
  return { shard: n, nodes: data.nodes }
}

async function allNodes(dir, manifest) {
  const out = []
  const corrupt = []
  for (let n = 0; n <= (manifest?.active_shard ?? 0); n++) {
    const s = await loadShard(dir, n)
    if (s.corrupt) { corrupt.push(s.corrupt); continue }
    out.push(...s.nodes)
  }
  return { nodes: out, corrupt }
}

async function loadIdMap(dir) {
  const f = join(dir, 'id_map.json')
  if (!existsSync(f)) return null
  const m = tryParseJson(await readFile(f, 'utf8'))
  return m && typeof m === 'object' ? m : {}
}

async function buildIdMap(dir, manifest) {
  const m = {}
  for (let n = 0; n <= (manifest?.active_shard ?? 0); n++) {
    const s = await loadShard(dir, n)
    if (s.corrupt) continue
    for (const node of s.nodes) if (node && node.id) m[node.id] = s.shard
  }
  return m
}

async function saveIdMap(dir, m) {
  await writeFile(join(dir, 'id_map.json'), JSON.stringify(m, null, 2) + '\n')
}

// Serialize writers: record + rebuild take the lock so two AIs can't lose each
// other's updates. Stale lock (older than 5s) is stolen.
let _locked = false
async function withLock(dir, fn) {
  const lock = join(dir, '.lock')
  for (let i = 0; i < 20; i++) {
    try {
      const h = await open(lock, 'wx')
      await h.close()
      _locked = true
      try { return await fn() } finally { _locked = false; await rm(lock, { force: true }) }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try {
        const st = await statFile(lock)
        if (Date.now() - st.mtimeMs > 5000) { await rm(lock, { force: true }); continue }
      } catch { continue }
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  fail('FAIL: could not acquire write lock (another writer busy)')
}

async function init(dir) {
  await mkdir(join(dir, 'nodes'), { recursive: true })
  await mkdir(join(dir, 'features'), { recursive: true })
  const manifest = await loadManifest(dir)
  if (!manifest) await saveManifest(dir, { schema_version: SCHEMA_VERSION, updated: today(), active_shard: 0, node_count: 0, seed_id: null, path_features: {} })
  if (!existsSync(join(dir, 'index.0.json'))) await writeFile(join(dir, 'index.0.json'), JSON.stringify({ shard: 0, nodes: [] }, null, 2) + '\n')
  if (!existsSync(join(dir, 'tags_index.json'))) await saveTags(dir, {})
  if (!existsSync(join(dir, 'id_map.json'))) await saveIdMap(dir, {})
  if (!existsSync(join(dir, 'words_index.json'))) await saveWordsIndex(dir, {})
  if (!existsSync(join(dir, 'symbol_index.json'))) await writeFile(join(dir, 'symbol_index.json'), '{}\n')
  const cliPath = fileURLToPath(import.meta.url)
  for (const [f, c] of [['PROTOCOL.md', PROTOCOL.replaceAll('<atlas>', cliPath)], ['rules.md', RULES], ['README.md', README]]) {
    if (!existsSync(join(dir, f))) await writeFile(join(dir, f), c)
  }
  console.log(`Atlas initialized at ${dir}`)
  await check(dir)
}

// Find the package root by walking up until a package.json named
// atlas-owner is found. Works whether this file runs from the repo
// (skill/scripts/), the npm install (skill/scripts/), or a skill copy
// (scripts/ inside skills/atlas-owner) — "../../" alone is wrong for
// skill copies and would point plugin/ at a nonexistent path.
function findPkgRoot(from = dirname(fileURLToPath(import.meta.url))) {
  let d = from
  while (d && d !== dirname(d)) {
    const pkg = join(d, 'package.json')
    if (existsSync(pkg)) {
      try { if ((JSON.parse(readFileSync(pkg, 'utf8')).name || '') === 'atlas-owner') return d } catch { /* keep walking */ }
    }
    d = dirname(d)
  }
  return from
}

// Auto-install: register atlas MCP server + enforce plugin in the global
// opencode config so a fresh session has both without manual editing.
async function setup() {
  const home = process.env.HOME || ''
  const cfgPath = join(home, '.config', 'opencode', 'opencode.json')
  const cfg = existsSync(cfgPath) ? (tryParseJson(await readFile(cfgPath, 'utf8')) || {}) : {}
  const root = findPkgRoot()
  if (root === dirname(fileURLToPath(import.meta.url)) || !existsSync(join(root, 'plugin', 'index.js'))) {
    console.error('FAIL: atlas setup must run from a repo/npm install, not a skill copy.')
    return
  }
  const pluginPath = join(root, 'plugin', 'index.js')
  const mcpServerPath = join(root, 'plugin', 'mcp-server.js')
  let changed = false

  // opencode config has two shapes in the wild:
  //   v2: cfg.plugins = [...]  + cfg.mcp.servers = {...}
  //   v1: cfg.plugin  = [...]  + cfg.mcp = {...}
  // Handle whichever the file already uses; don't mix them.
  const v2 = Array.isArray(cfg.plugins) || Boolean(cfg.mcp && !cfg.mcp.atlas && cfg.mcp.servers)
  if (v2) {
    if (!Array.isArray(cfg.plugins)) cfg.plugins = []
    if (!cfg.plugins.some((p) => p && p.includes('atlas-owner'))) {
      cfg.plugins.push(pluginPath)
      changed = true
    }
    if (!cfg.mcp) cfg.mcp = {}
    if (!cfg.mcp.servers) cfg.mcp.servers = {}
    const existing = cfg.mcp.servers.atlas
    const entry = { type: 'local', command: ['node', mcpServerPath], disabled: false }
    const isSame = existing && existing.type === 'local'
      && Array.isArray(existing.command) && existing.command[0] === 'node' && existing.command[1] === mcpServerPath
    if (!isSame) {
      cfg.mcp.servers.atlas = entry
      changed = true
    }
  } else {
    if (!Array.isArray(cfg.plugin)) cfg.plugin = []
    if (!cfg.plugin.some((p) => p && p.includes('atlas-owner/plugin/index.js'))) {
      cfg.plugin.push(pluginPath)
      changed = true
    }
    if (!cfg.mcp) cfg.mcp = {}
    const existing = cfg.mcp.atlas
    const entry = { type: 'local', command: ['node', mcpServerPath], enabled: true }
    const isSame = existing && existing.type === 'local'
      && Array.isArray(existing.command) && existing.command[0] === 'node' && existing.command[1] === mcpServerPath
    if (!isSame) {
      cfg.mcp.atlas = entry
      changed = true
    }
  }

  await mkdir(dirname(cfgPath), { recursive: true })
  await writeFile(cfgPath, JSON.stringify(cfg, null, 2) + '\n')
  if (changed) console.log(`atlas installed into ${cfgPath}\n  plugin: ${pluginPath}\n  mcp:    ${mcpServerPath}\nRestart opencode for it to take effect.`)
  else console.log(`atlas already installed in ${cfgPath} (no change)`)
}

// Read the "version" field of a package.json without requiring it (file may
// not be a valid module). Returns null on any failure.
function pkgVersion(pkgPath) {
  try { return JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? null } catch { return null }
}

// Best-effort shell command; returns stdout trimmed or null.
function sh(cmd, args) {
  try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 }).stdout.trim() || null } catch { return null }
}

// Compare versions of every installed atlas: the copy this CLI is running
// from, the npm global install, the opencode skill copy, and the path wired
// into the opencode MCP config. Prints a table + what to run to fix drift.
async function doctor() {
  const home = process.env.HOME || ''
  const thisFile = fileURLToPath(import.meta.url)
  const thisRoot = findPkgRoot(dirname(thisFile))
  const mine = pkgVersion(join(thisRoot, 'package.json')) ?? (() => {
    try { return /const VERSION = '([^']+)'/.exec(readFileSync(thisFile, 'utf8'))?.[1] ?? null } catch { return null }
  })()
  const rows = [['where', 'version', 'status']]

  // A copy is fine when its atlas.mjs bytes equal the file this CLI runs from.
  // Never compare against npm's published version: this repo can be ahead of it.
  const sameAs = (p) => { try { return existsSync(p) && readFileSync(p, 'utf8') === readFileSync(thisFile, 'utf8') } catch { return false } }

  const skill = join(home, '.config', 'opencode', 'skills', 'atlas-owner', 'scripts', 'atlas.mjs')
  const skillOk = sameAs(skill)
  const skillV = !existsSync(skill) ? null : (skillOk ? mine : 'drifted')

  const cfgPath = join(home, '.config', 'opencode', 'opencode.json')
  const cfg = existsSync(cfgPath) ? tryParseJson(readFileSync(cfgPath, 'utf8')) : null
  // v2: mcp.servers.atlas; v1: mcp.atlas
  const mcpPath = cfg?.mcp?.servers?.atlas?.command?.[1] || cfg?.mcp?.atlas?.command?.[1] || null
  // MCP command points at plugin/mcp-server.js (same package as its atlas.mjs).
  const mcpPkgCli = mcpPath ? join(dirname(mcpPath), '..', 'skill', 'scripts', 'atlas.mjs') : null
  const mcpOk = Boolean(mcpPkgCli) && sameAs(mcpPkgCli)
  const mcpV = !mcpPath ? null : (mcpOk ? mine : (existsSync(mcpPath) ? 'drifted' : 'missing'))

  const globalRoot = sh('npm', ['root', '-g'])
  // Report the version embedded in the global atlas.mjs, same check as skill copy.
  const globalCli = globalRoot ? join(globalRoot, 'atlas-owner', 'skill', 'scripts', 'atlas.mjs') : null
  const globalOk = Boolean(globalCli) && sameAs(globalCli)
  const globalV = globalCli && existsSync(globalCli)
    ? (/const VERSION = '([^']+)'/.exec(readFileSync(globalCli, 'utf8'))?.[1] ?? 'unknown')
    : null

  // Is the live runtime plugin (plugins2) the v6 version?
  const liveDir = join(home, '.config', 'opencode', 'plugins2', 'atlas-owner', 'index.ts')
  let pluginV = null, pluginOk = false
  if (existsSync(liveDir)) {
    const t = readFileSync(liveDir, 'utf8')
    pluginOk = !/execute\.after/.test(t) && !/change: \$\{target\}/.test(t)
    pluginV = pluginOk ? 'v6' : 'v5 (auto-record)'
  }

  const pushes = []
  const push = (where, v, ok, note) => {
    rows.push([where, v ?? 'missing', ok ? 'ok' : (v ? 'drifted' : 'missing'), note || ''])
    if (!ok) pushes.push(note || `fix ${where}`)
  }

  push('this CLI', mine, true, '')
  push('npm global', globalV, globalOk, globalOk ? '' : `copy ${thisFile} -> ${globalCli}`)
  push('skill copy', skillV, skillOk, skillOk ? '' : `copy ${thisFile} -> ${skill}`)
  push('MCP config', mcpV, mcpOk, mcpOk ? '' : `re-run: atlas setup`)
  push('live plugin', pluginV, pluginOk, pluginOk ? '' : `sync ${join(thisRoot, 'plugin', 'index.js')} -> ${liveDir}`)

  const w = Math.max(...rows.map((r) => r[0].length), 6)
  console.log('atlas install status (this CLI: ' + mine + '):')
  for (const [a, b, c, d] of rows) {
    console.log(`  ${a.padEnd(w)}  ${(b ?? '').padEnd(9)}  ${c.padEnd(8)}${d ? '→ ' + d : ''}`)
  }
  console.log('  Note: opencode loads MCP/plugin at session start. After updating, restart opencode.')
  if (pushes.length) console.log('\nFix:\n  ' + pushes.join('\n  '))
}

function parseConn(raw) {
  if (!raw) return []
  const out = []
  for (const s of String(raw).split(',').map((x) => x.trim()).filter(Boolean)) {
    const parts = s.split(':')
    if (parts.length > 2) { out.push({ id: parts[0], type: parts[1], bad: s }); continue }
    const id = (parts[0] || '').trim()
    const type = ((parts[1] || 'relates').trim() || 'relates').trim()
    out.push({ id, type })
  }
  return out
}

// Generate the next id for a prefix. Uses the global next_seq counter when
// present (migration backfills it to >= max existing suffix, so auto-ids never
// collide); falls back to scanning ids (legacy) if next_seq is missing.
function nextId(man, prefix, ids) {
  if (typeof man.next_seq === 'number') {
    const seq = man.next_seq + 1
    man.next_seq = seq
    return `${prefix}-${String(seq).padStart(3, '0')}`
  }
  let max = 0
  for (const id of ids || []) {
    if (id.startsWith(prefix + '-')) {
      const num = parseInt(id.slice(prefix.length + 1), 10)
      if (!Number.isNaN(num) && num > max) max = num
    }
  }
  return `${prefix}-${String(max + 1).padStart(3, '0')}`
}

async function record(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  if (opts.id && !isValidId(opts.id)) { fail(`FAIL: invalid --id "${opts.id}" (expected e.g. BUG-001)`); return }
  if (!TYPES.includes(opts.type)) { fail(`FAIL: invalid --type "${opts.type}". Valid: ${TYPES.join(', ')}`); return }
  if (!STATUSES.includes(opts.status)) { fail(`FAIL: invalid --status "${opts.status}". Valid: ${STATUSES.join(', ')}`); return }
  const summary = opts.summary
  if (!summary || !summary.trim()) { fail('FAIL: --summary required (non-empty)'); return }
  // Quality gate at write time: a log-line summary (`change: path ...`,
  // `verify: cmd passed`) carries no fact. Reject it unless a detail file
  // holds the actual content. Keeps check green instead of failing later.
  if (JUNK_SUMMARY_RE.test(summary) && !opts.file) {
    fail('FAIL: --summary is a log line with no fact (change:/verify:). Write one short sentence about what changed and why, or pass --file nodes/ID.md with details')
    return
  }
  const tags = opts.tags ? [...new Set(opts.tags.split(',').map((t) => t.trim()).filter(Boolean))] : []
  const conn = parseConn(opts.conn)
  // Over-long summary: don't drop it. Store the full text in nodes/{ID}.md and
  // keep a truncated summary in the node so nothing is lost.
  let overflow = null
  if (summary.length > LIMITS.MAX_SUMMARY_CHARS) overflow = summary
  let filePath = null
  if (opts.file) {
    filePath = resolveNodeFile(dir, opts.file)
    if (!filePath) { fail(`FAIL: --file not found: ${opts.file}`); return }
    // Trust boundary: the detail file must stay inside the project root.
    const root = resolve(dirname(dir)) + sep
    if (!filePath.startsWith(root)) { fail(`FAIL: --file outside project: ${opts.file}`); return }
    const text = await readFile(filePath, 'utf8')
    const lines = text.trimEnd().split('\n').length
    if (lines > LIMITS.MAX_MD_LINES) { fail(`FAIL: node file ${lines} lines > limit ${LIMITS.MAX_MD_LINES}`); return }
  }

  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    if (!man) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
    const idMap = await loadIdMap(dir)
    const scanNodes = () => allNodes(dir, man).then((r) => r.nodes)
    const ids = idMap ? Object.keys(idMap) : null

    let id = opts.id
    if (!id) {
      const prefix = PREFIX[opts.type]
      id = nextId(man, prefix, ids ?? (await scanNodes()).map((n) => n.id))
    } else if ((idMap && idMap[id] !== undefined) || (!idMap && (await scanNodes()).some((n) => n.id === id))) {
      fail(`FAIL: duplicate node id ${id}`); return
    }
    if (!isValidId(id)) { fail(`FAIL: invalid --id "${id}" (expected e.g. BUG-001)`); return }
    // Keep next_seq as the global max suffix so a later auto-id never collides
    // with an explicit --id that used a higher number.
    if (typeof man.next_seq !== 'number') man.next_seq = 0
    const idSuffix = parseInt(id.slice(id.lastIndexOf('-') + 1), 10)
    if (idSuffix > man.next_seq) man.next_seq = idSuffix

    const emptyGraph = idMap ? Object.keys(idMap).length === 0 : (await scanNodes()).length === 0
    if (conn.length === 0 && !emptyGraph) { fail('FAIL: --conn required (>= 1 edge). Format: ID:type,ID:type'); return }
    const seen = new Set()
    for (const c of conn) {
      if (c.bad) { fail(`FAIL: --conn format invalid "${c.bad}" (expected ID:type)`); return }
      if (!isValidId(c.id)) { fail(`FAIL: --conn id invalid "${c.id}" (expected e.g. BUG-001)`); return }
      if (c.id === id) { fail(`FAIL: --conn self-loop ${c.id} -> itself`); return }
      if (!CONN_TYPES.includes(c.type)) { fail(`FAIL: --conn type "${c.type}" invalid`); return }
      const exists = idMap ? idMap[c.id] !== undefined : (await scanNodes()).some((n) => n.id === c.id)
      if (!exists) { fail(`FAIL: --conn -> unknown node ${c.id}`); return }
      const key = `${c.id}:${c.type}`
      if (seen.has(key)) { fail(`FAIL: --conn duplicate ${key}`); return }
      seen.add(key)
    }

    const node = { id, type: opts.type, status: opts.status, date: today(), time: nowTime(), tags, summary: overflow ? summary.slice(0, LIMITS.MAX_SUMMARY_CHARS) : summary, conn }
    if (opts.loc) node.loc = opts.loc
    if (opts.commit) node.commit = opts.commit
    const shardNum = man.active_shard
    const shard = await loadShard(dir, shardNum)
    if (shard.corrupt) { fail(`FAIL: active shard corrupt: ${shard.corrupt}. Run: atlas check`); return }
    shard.nodes.push(node)
    await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(shard, null, 2) + '\n')
    man.node_count++
    if (shard.nodes.length >= LIMITS.MAX_NODES_PER_SHARD) {
      man.active_shard++
      await writeFile(join(dir, `index.${man.active_shard}.json`), JSON.stringify({ shard: man.active_shard, nodes: [] }, null, 2) + '\n')
    }
    await saveManifest(dir, man)

    if (idMap) { idMap[id] = shardNum; await saveIdMap(dir, idMap) }

    const tagsIndex = await loadTags(dir)
    for (const t of tags) {
      ;(tagsIndex[t] ??= []).push({ id, shard: shardNum })
    }
    await saveTags(dir, tagsIndex)

    // Maintain words_index incrementally when it has been rebuilt (active).
    const wIdx = await loadWordsIndex(dir)
    if (wIdx && Object.keys(wIdx).length) {
      indexNodeWords(wIdx, node, shardNum)
      await saveWordsIndex(dir, wIdx)
    }

    // Over-long summary: store the full text as the node's detail file so
    // nothing is lost. Truncate the stored summary so check stays green.
    if (overflow) {
      await writeNodeDetail(dir, man, node, overflow + '\n')
    }

    // Copy the detail file into nodes/<feature>/{ID}.md so `get` can show it. The file
    // may live outside atlas/ (project root) but never outside the project.
    if (filePath) {
      await writeNodeDetail(dir, man, node, await readFile(filePath, 'utf8'))
    }

    // M6a: features/ is derived from active nodes; rebuild the whole view so
    // a new node lands in its folder without leaving stale files behind.
    await syncFeatures(dir, man)
    console.log(`recorded ${id} -> index.${shardNum}.json`)
  })
}

// M6a: per-feature case folders. A node's "feature" is derived deterministically:
// loc/path -> path_features mapping (longest prefix wins) when mapped, else
// tags[0] (if not 'auto'), else first summary word, else _uncategorized.
// `features/` is a DERIVED view of active nodes: rebuilt as a whole on every
// mutation (record/update/delete/prune/feature) and checked by `features-fresh`,
// never appended piecemeal. Archived nodes never appear in it.
function featureFromLoc(path, pf) {
  if (!path || !pf || typeof pf !== 'object') return null
  let best = null
  let bestLen = -1
  for (const [prefix, feature] of Object.entries(pf)) {
    if (!prefix || typeof feature !== 'string') continue
    const pr = prefix.replace(/[/\\]+$/, '')
    if (path === pr || path.startsWith(pr + '/') || path.startsWith(pr + '\\')) {
      if (pr.length > bestLen) { best = feature; bestLen = pr.length }
    }
  }
  return best
}

// Feature folder names become path segments under atlas/features/: lowercase,
// [a-z0-9_-] only, never '.' or '..'.
function featureSlug(name) {
  const raw = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return raw && raw !== '.' && raw !== '..' ? raw : '_uncategorized'
}

function featureName(node, manifest, hint) {
  const pf = (manifest && manifest.path_features) || {}
  const path = node?.loc ? node.loc.split(':')[0] : (hint || '')
  if (path) {
    const f = featureFromLoc(path, pf)
    if (f) return featureSlug(f)
  }
  const tag = (node?.tags || []).find((t) => t && t !== 'auto')
  if (tag) return featureSlug(tag)
  const first = String(node?.summary || '').trim().split(/\s+/)[0]
  if (first && !STOPWORDS.has(first.toLowerCase())) return featureSlug(first)
  return '_uncategorized'
}

// Kept for query/context: { feature, source } using the same resolution order.
function inferFeature(node, manifest, hint) {
  const pf = (manifest && manifest.path_features) || {}
  const path = node?.loc ? node.loc.split(':')[0] : (hint || '')
  if (path && featureFromLoc(path, pf)) return { feature: featureName(node, manifest, hint), source: 'path' }
  const tag = (node?.tags || []).find((t) => t && t !== 'auto')
  if (tag) return { feature: featureName(node, manifest, hint), source: 'tags' }
  const first = String(node?.summary || '').trim().split(/\s+/)[0]
  if (first && !STOPWORDS.has(first.toLowerCase())) return { feature: featureName(node, manifest, hint), source: 'tags' }
  return { feature: '_uncategorized', source: 'uncategorized' }
}

function featureLine(node) {
  return `- ${node.id} (${node.type}/${node.status}): ${node.summary}`
}

function featureFilesFor(feature, nodes) {
  const lines = nodes.map(featureLine)
  const files = { 'index.md': `# ${feature} feature cases\n` + (lines.length ? lines.join('\n') + '\n' : '') }
  const bugs = nodes.filter((n) => ['bug', 'negative', 'pitfall'].includes(n.type))
  if (bugs.length) files['BUGS.md'] = `# ${feature} bugs\n` + bugs.map(featureLine).join('\n') + '\n'
  const edges = nodes.filter((n) => n.type === 'edge')
  if (edges.length) files['EDGES.md'] = `# ${feature} edge cases\n` + edges.map(featureLine).join('\n') + '\n'
  const issues = nodes.filter((n) => n.status === 'open' && ['bug', 'pitfall', 'edge', 'negative'].includes(n.type))
  if (issues.length) files['ISSUES.md'] = `# ${feature} open issues\n` + issues.map(featureLine).join('\n') + '\n'
  return files
}

// Replace atlas/features/ with the exact derived tree for active nodes.
// Idempotent: writes only when content differs, removes dirs/files that no
// longer belong (archived nodes vanish, empty feature dirs are not kept).
async function rebuildFeatures(dir, manifest, nodes) {
  const active = nodes.filter((n) => n && n.status !== 'archived')
  const byFeature = new Map()
  for (const n of active) {
    const f = featureName(n, manifest)
    if (!byFeature.has(f)) byFeature.set(f, [])
    byFeature.get(f).push(n)
  }
  const featRoot = join(dir, 'features')
  await mkdir(featRoot, { recursive: true })
  const wanted = new Set()
  let changed = 0
  for (const [feature, list] of byFeature) {
    const files = featureFilesFor(feature, list)
    await mkdir(join(featRoot, feature), { recursive: true })
    for (const [name, body] of Object.entries(files)) {
      wanted.add(`${feature}/${name}`)
      const fp = join(featRoot, feature, name)
      if (!existsSync(fp) || (await readFile(fp, 'utf8')) !== body) {
        await writeFile(fp, body)
        changed++
      }
    }
  }
  for (const entry of await readdir(featRoot, { withFileTypes: true })) {
    const p = join(featRoot, entry.name)
    if (entry.isDirectory()) {
      for (const f of await readdir(p)) {
        if (!wanted.has(`${entry.name}/${f}`)) { await rm(join(p, f), { force: true }); changed++ }
      }
      if ((await readdir(p)).length === 0) { await rm(p, { recursive: true, force: true }); changed++ }
    } else if (!wanted.has(entry.name)) { await rm(p, { force: true }); changed++ }
  }
  return { features: byFeature.size, changed }
}

// List every file under atlas/features/ keyed by 'feature/file.md'.
async function listFeatureFiles(dir) {
  const featRoot = join(dir, 'features')
  const out = {}
  if (!existsSync(featRoot)) return out
  for (const entry of await readdir(featRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    for (const f of await readdir(join(featRoot, entry.name))) {
      try { out[`${entry.name}/${f}`] = await readFile(join(featRoot, entry.name, f), 'utf8') } catch { /* skip */ }
    }
  }
  return out
}

async function syncFeatures(dir, manifest) {
  const { nodes } = await allNodes(dir, manifest)
  const feat = await rebuildFeatures(dir, manifest, nodes)
  const det = await syncNodeDetails(dir, manifest, nodes)
  return { ...feat, detailMoved: det.moved, detailRemoved: det.removed }
}

// Detail file location for a node: atlas/nodes/<feature>/<ID>.md when grouped,
// else legacy flat atlas/nodes/<ID>.md. Read paths check flat first (backwards
// compatible), then scan one-level subdirectories.
function nodeDetailFlat(dir, id) {
  return join(dir, 'nodes', `${id}.md`)
}

async function findNodeDetail(dir, id, manifest) {
  const flat = nodeDetailFlat(dir, id)
  if (existsSync(flat)) return flat
  if (manifest) {
    const { nodes } = await allNodes(dir, manifest)
    const node = nodes.find((n) => n && n.id === id)
    if (node) {
      const grouped = join(dir, 'nodes', featureName(node, manifest), `${id}.md`)
      if (existsSync(grouped)) return grouped
    }
  }
  const root = join(dir, 'nodes')
  if (existsSync(root)) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const cand = join(root, entry.name, `${id}.md`)
      if (existsSync(cand)) return cand
    }
  }
  return flat
}

// List every .md detail file under atlas/nodes, flat or one level deep.
// Returns { id -> absolutePath, rel } for check/rebuild.
async function listNodeDetailFiles(dir) {
  const root = join(dir, 'nodes')
  const out = []
  if (!existsSync(root)) return out
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push({ id: entry.name.replace(/\.md$/, ''), rel: entry.name, abs: join(root, entry.name), grouped: false })
    } else if (entry.isDirectory()) {
      for (const f of await readdir(join(root, entry.name))) {
        if (!f.endsWith('.md')) continue
        out.push({ id: f.replace(/\.md$/, ''), rel: `${entry.name}/${f}`, abs: join(root, entry.name, f), grouped: true })
      }
    }
  }
  return out
}

// Move every detail file into atlas/nodes/<feature>/<ID>.md (or back to flat
// when the node is archived/unknown). Returns counts; only rewrites when drift.
async function syncNodeDetails(dir, manifest, nodes) {
  const root = join(dir, 'nodes')
  await mkdir(root, { recursive: true })
  const byId = new Map((nodes || []).map((n) => [n.id, n]))
  const existing = await listNodeDetailFiles(dir)
  let moved = 0, kept = 0, removed = 0
  for (const e of existing) {
    const node = byId.get(e.id)
    if (!node || node.status === 'archived') {
      await rm(e.abs, { force: true })
      removed++
      if (e.grouped) {
        const parent = dirname(e.abs)
        if ((await readdir(parent)).length === 0) await rm(parent, { recursive: true, force: true })
      }
      continue
    }
    const target = join(root, featureName(node, manifest), `${e.id}.md`)
    if (resolve(e.abs) === resolve(target)) { kept++; continue }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, await readFile(e.abs, 'utf8'))
    await rm(e.abs, { force: true })
    if (e.grouped) {
      const parent = dirname(e.abs)
      if ((await readdir(parent)).length === 0) await rm(parent, { recursive: true, force: true })
    }
    moved++
  }
  // drop empty feature subdirs left behind
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const p = join(root, entry.name)
    if ((await readdir(p)).length === 0) await rm(p, { recursive: true, force: true })
  }
  return { moved, kept, removed }
}

// Write a detail file at its canonical grouped path.
async function writeNodeDetail(dir, manifest, nodeOrId, content) {
  const node = typeof nodeOrId === 'string' ? null : nodeOrId
  const id = typeof nodeOrId === 'string' ? nodeOrId : nodeOrId.id
  let target = nodeDetailFlat(dir, id)
  if (manifest) {
    if (node) target = join(dir, 'nodes', featureName(node, manifest), `${id}.md`)
    else {
      const { nodes } = await allNodes(dir, manifest)
      const found = nodes.find((n) => n && n.id === id)
      if (found) target = join(dir, 'nodes', featureName(found, manifest), `${id}.md`)
    }
  }
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content)
  return target
}

// `atlas feature <name> --paths a,b | --remove-path p [dir]`: maintain the
// path-prefix -> feature mapping in manifest.path_features.
async function featureCmd(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const name = String(opts._name || '').trim()
  if (!name) { fail('FAIL: atlas feature <name> required'); return }
  if (!opts.paths && !opts['remove-path']) { fail('FAIL: feature needs --paths or --remove-path'); return }
  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    if (!man.path_features || typeof man.path_features !== 'object') man.path_features = {}
    const pf = man.path_features
    if (opts['remove-path']) {
      for (const p of opts['remove-path'].split(',').map((s) => s.trim()).filter(Boolean)) {
        if (pf[p] === undefined) { console.log(`path not mapped: ${p}`); continue }
        delete pf[p]
        console.log(`removed ${p} (was ${name})`)
      }
    } else {
      const added = []
      for (const p of opts.paths.split(',').map((s) => s.trim()).filter(Boolean)) {
        const existing = pf[p]
        if (existing && existing !== name) { fail(`FAIL: path ${p} already mapped to ${existing}`); return }
        pf[p] = name
        added.push(p)
        console.log(`mapped ${p} -> ${name}`)
      }
      // Rebuild the derived feature view so every active node follows the new
      // mapping (and the old feature folder shrinks accordingly).
      const synced = await syncFeatures(dir, man)
      console.log(`features rebuilt (${synced.features} folder(s), ${synced.changed} file(s) updated)`)
    }
    await saveManifest(dir, man)
  })
}

// `atlas context <filepath> [dir]`: preflight enabler for M6b — infer the
// feature from a path and list its nodes, open bugs/issues first, top 10.
async function contextCmd(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const p = String(opts._path || '').trim()
  if (!p) { fail('FAIL: atlas context <filepath> required'); return }
  const feat = featureFromLoc(p, manifest.path_features) || '_uncategorized'
  const { nodes } = await allNodes(dir, manifest)
  const score = (n) => (n.status === 'open' ? 10 : 0) + (['bug', 'pitfall', 'edge', 'negative'].includes(n.type) ? 5 : 0)
  const list = nodes
    .filter((n) => n.status !== 'archived' && inferFeature(n, manifest).feature === feat)
    .sort((a, b) => score(b) - score(a))
  const top = list.slice(0, 10)
  console.log(`context ${p}: feature=${feat}${list.length ? ` (${list.length} nodes)` : ''}`)
  if (!top.length) { console.log('  (no nodes)'); return }
  for (const n of top) printNode(dir, n)
}

function scoreNode(node, words, tagFilter) {
  const summary = (node.summary || '').toLowerCase()
  const tags = (node.tags || []).map((t) => t.toLowerCase())
  const id = (node.id || '').toLowerCase()
  if (tagFilter.length) {
    if (!tagFilter.some((tf) => tags.includes(tf.toLowerCase()))) return -1
  }
  let score = 0
  for (const w of words) {
    if (id === w) score += 10
    else if (id.includes(w)) score += 6
    if (tags.includes(w)) score += 5
    if (summary.includes(w)) score += 3
    else if (summary.includes(w.slice(0, 4))) score += 1
  }
  // Tag-only queries match on tags alone; wordless + tagless matches nothing.
  if (score === 0 && words.length > 0) return -1
  return score
}

// ponytail: `file:` query matches node.loc prefix. A bare file name (no dir)
// also matches any loc ending with that name, so "file:feed.ts" hits
// "src/feed.ts:1". No parser — string prefix is enough for a lookup hint.
function fileLocMatch(loc, path) {
  if (!loc) return false
  if (loc === path) return true
  if (loc.startsWith(path + ':')) return true
  if (!path.includes('/') && !path.includes('\\')) {
    const base = loc.split(':')[0]
    if (base === path || base.endsWith('/' + path)) return true
  }
  return false
}

// Narrow to the shards that actually hold tagged nodes when --tags is given.
// tags_index v2 entries are {id, shard}; legacy entries are plain id strings.
async function tagCandidates(dir, manifest, tagFilter) {
  const tagsIndex = await loadTags(dir)
  const folded = {}
  for (const [k, v] of Object.entries(tagsIndex)) folded[k.toLowerCase()] = v
  const shards = new Set()
  const ids = new Set()
  for (const tf of tagFilter) {
    const list = folded[tf.toLowerCase()]
    if (!list) continue
    for (const e of list) {
      if (typeof e === 'string') ids.add(e)
      else { ids.add(e.id); if (typeof e.shard === 'number') shards.add(e.shard) }
    }
  }
  if (!ids.size) return { nodes: [], corrupt: [] }
  if (shards.size) {
    const nodes = []
    const corrupt = []
    for (const s of shards) {
      const sh = await loadShard(dir, s)
      if (sh.corrupt) corrupt.push(sh.corrupt)
      else nodes.push(...sh.nodes)
    }
    return { nodes, corrupt }
  }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  return { nodes: nodes.filter((n) => ids.has(n.id)), corrupt }
}

// Build the inverted words index (word -> [{id, shard}]) from summary + tags
// + id. Mutates the passed index object (idempotent per node id).
function wordKey(w) {
  const key = String(w).toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  if (key.length < WORD_MIN_LEN) return null
  if (WORD_STOP.has(key)) return null
  if (!/[a-z]/.test(key)) return null // pure numbers / punctuation / `2>&1`
  if (/[|&<>]/.test(key)) return null
  if (/^[a-z]{2,}-\d+$/.test(key)) return null // ids live in id_map, not here
  return key
}

function indexNodeWords(index, node, shard) {
  const add = (w, filter) => {
    const key = filter ? wordKey(w) : w
    if (!key) return
    let list = index[key]
    if (!list) list = index[key] = []
    if (!list.some((e) => e.id === node.id)) list.push({ id: node.id, shard })
  }
  // ponytail: auto-tagged nodes are an episode log, not retrieval memory.
  // Their summary is `change: <path> (+a/-b) — edit via tool`; indexing it
  // bloats words_index with shell tokens and floods query() with duplicates.
  // They stay reachable via --tags auto (tags_index) and `recent`.
  const isAuto = Array.isArray(node.tags) && node.tags.includes('auto')
  if (!isAuto) {
    for (const w of (node.summary || '').split(/\s+/)) add(w, true)
  }
  for (const t of node.tags || []) {
    if (t !== 'auto' && t !== 'verify') add(t, true)
  }
  // ponytail: ids are already O(1) via id_map; indexing them adds N keys
  // (`FEAT-001`, `TASK-002`, ...) with zero retrieval value.
}

function removeNodeFromWords(index, nodeId) {
  for (const k of Object.keys(index)) {
    index[k] = index[k].filter((e) => (typeof e === 'string' ? e : e.id) !== nodeId)
    if (!index[k].length) delete index[k]
  }
}

async function rebuildWordsIndex(dir, manifest, idMap) {
  const { nodes } = await allNodes(dir, manifest)
  const index = {}
  for (const n of nodes) indexNodeWords(index, n, idMap?.[n.id])
  await saveWordsIndex(dir, index)
  return index
}

// ponytail: index is a HINT — union candidate ids across query words, then
// score full nodes from only those shards. Wordless queries fall back to
// allNodes so an empty/blank query still lists everything.
async function wordCandidates(dir, manifest, words, index) {
  if (!words.length) return allNodes(dir, manifest)
  const ids = new Set()
  const shards = new Set()
  for (const w of words) {
    const list = index[w.toLowerCase()]
    if (!list) continue
    for (const e of list) {
      if (typeof e === 'string') ids.add(e)
      else { ids.add(e.id); if (typeof e.shard === 'number') shards.add(e.shard) }
    }
  }
  if (!ids.size) return { nodes: [], corrupt: [] }
  if (shards.size) {
    const nodes = []
    const corrupt = []
    for (const s of shards) {
      const sh = await loadShard(dir, s)
      if (sh.corrupt) corrupt.push(sh.corrupt)
      else nodes.push(...sh.nodes.filter((n) => ids.has(n.id)))
    }
    return { nodes, corrupt }
  }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  return { nodes: nodes.filter((n) => ids.has(n.id)), corrupt }
}

const clampLimit = (raw, def, max) => Math.max(0, Math.min(parseInt(raw, 10) || def, max))

function printNode(dir, n) {
  const hasFile = existsSync(join(dir, 'nodes', `${n.id}.md`)) || existsSync(join(dir, 'nodes', featureName(n, null), `${n.id}.md`)) ? ' +md' : ''
  console.log(`[${n.id}] ${n.type}/${n.status} #${(n.tags || []).join('#')} — ${n.summary}${hasFile}`)
}

async function query(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  if (opts.features) {
    const { nodes } = await allNodes(dir, manifest)
    const counts = {}
    for (const n of nodes) {
      if (n.status === 'archived' && !opts.all) continue
      const f = inferFeature(n, manifest).feature
      counts[f] = (counts[f] || 0) + 1
    }
    const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    console.log(`features: ${entries.length}`)
    if (!entries.length) { console.log('  (no nodes)'); return }
    for (const [f, c] of entries) console.log(`  ${String(c).padStart(3)}  ${f}`)
    return
  }
  const words = opts._q ? opts._q.toLowerCase().split(/\s+/).filter(Boolean) : []
  const tagFilter = opts.tags ? opts.tags.split(',').map((t) => t.trim()).filter(Boolean) : []
  const limit = clampLimit(opts.limit, 5, 20)

  let since = null
  if (opts.since) {
    const n = parseInt(opts.since, 10)
    if (!Number.isFinite(n)) { fail('FAIL: --since needs a number of days'); return }
    const d = new Date()
    d.setDate(d.getDate() - n)
    const p = (x) => String(x).padStart(2, '0')
    since = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  const fileQuery = words.find((w) => w.startsWith('file:'))
  let source
  if (fileQuery) {
    // file: prefix bypasses the word index — matches on node.loc, not summary.
    source = await allNodes(dir, manifest)
  } else if (tagFilter.length) {
    source = await tagCandidates(dir, manifest, tagFilter)
  } else {
    const wIdx = await loadWordsIndex(dir)
    // ponytail: index active only when rebuilt (has keys); empty/missing index
    // falls back to allNodes so partial data never regresses.
    source = (wIdx && Object.keys(wIdx).length)
      ? await wordCandidates(dir, manifest, words, wIdx)
      : await allNodes(dir, manifest)
  }
  if (source.corrupt.length) console.error(`WARN: skipping corrupt shard file(s): ${source.corrupt.join(', ')}. Run: atlas check`)

  let nodes = source.nodes
  if (!opts.all) nodes = nodes.filter((n) => n.status !== 'archived')
  if (since) nodes = nodes.filter((n) => (n.date || '') >= since)
  if (opts.feature) nodes = nodes.filter((n) => inferFeature(n, manifest).feature === String(opts.feature).trim())

  let matches
  if (fileQuery) {
    const path = fileQuery.slice(5)
    matches = nodes.filter((n) => fileLocMatch(n.loc, path))
  } else {
    matches = nodes.filter((n) => scoreNode(n, words, tagFilter) >= 0)
  }
  if (!words.length && !tagFilter.length) matches = nodes
  matches.sort((a, b) => scoreNode(b, words, tagFilter) - scoreNode(a, words, tagFilter))
  const top = matches.slice(0, limit)
  if (opts.compact) {
    for (const n of top) console.log(`${n.id} | ${n.summary}`)
  } else {
    for (const n of top) printNode(dir, n)
  }
  console.log(`(${top.length}/${matches.length} nodes)`)
}

async function get(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const id = opts._id
  if (!isValidId(id)) { fail(`FAIL: invalid id "${id}" (expected e.g. BUG-001)`); return }
  const idMap = await loadIdMap(dir)
  let n = null
  let corrupt = []
  if (idMap) {
    const sh = idMap[id]
    if (sh !== undefined) {
      const s = await loadShard(dir, sh)
      if (s.corrupt) corrupt = [s.corrupt]
      else n = s.nodes.find((x) => x.id === id)
    }
  } else {
    const r = await allNodes(dir, manifest)
    corrupt = r.corrupt
    n = r.nodes.find((x) => x.id === id)
  }
  if (corrupt.length) console.error(`WARN: skipping corrupt shard file(s): ${corrupt.join(', ')}. Run: atlas check`)
  if (!n) { fail(`FAIL: node ${id} not found`); return }
  console.log(`id:      ${n.id}`)
  console.log(`type:    ${n.type}`)
  console.log(`status:  ${n.status}`)
  console.log(`date:    ${n.date}${n.time ? ' ' + n.time : ''}`)
  console.log(`tags:    ${(n.tags || []).join(', ')}`)
  console.log(`summary: ${n.summary}`)
  console.log(`conn:    ${(n.conn || []).map((c) => `${c.id}:${c.type}`).join(', ')}`)
  if (n.loc) console.log(`loc:     ${n.loc}`)
  if (n.commit) console.log(`commit:  ${n.commit}`)
  const f = await findNodeDetail(dir, n.id, manifest)
  if (existsSync(f)) {
    const rel = relative(dir, f).replaceAll('\\', '/')
    console.log(`\n--- ${rel} ---`)
    console.log((await readFile(f, 'utf8')).trim())
  }
}

async function recent(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const limit = Math.max(1, clampLimit(opts.limit, 10, 50))
  const { nodes, corrupt } = await allNodes(dir, manifest)
  if (corrupt.length) console.error(`WARN: skipping corrupt shard file(s): ${corrupt.join(', ')}. Run: atlas check`)
  const stamp = (n) => `${n.date || ''} ${n.time || ''}`
  const newest = nodes.filter((n) => n.status !== 'archived').sort((a, b) => stamp(b).localeCompare(stamp(a))).slice(0, limit)
  if (!newest.length) { console.log('(no nodes)'); return }
  for (const n of newest) printNode(dir, n)
  console.log(`(${newest.length}/${manifest.node_count} nodes)`)
}

async function stat(dir) {  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  if (corrupt.length) console.error(`WARN: ${corrupt.length} corrupt shard(s) skipped. Run: atlas check`)
  const byType = {}
  const byStatus = {}
  for (const n of nodes) {
    byType[n.type] = (byType[n.type] || 0) + 1
    byStatus[n.status] = (byStatus[n.status] || 0) + 1
  }
  const t = Object.entries(byType).map(([k, v]) => `${k}=${v}`).join(' ')
  const s = Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join(' ')
  console.log(`total=${nodes.length} shards=${(manifest.active_shard ?? 0) + 1} ${t} | ${s}`)
}

async function rebuild(dir) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const { nodes, corrupt } = await allNodes(dir, man)
    if (corrupt.length) { fail(`FAIL: cannot rebuild with corrupt shard(s): ${corrupt.join(', ')}`); return }
    const idMap = await buildIdMap(dir, man)
    await saveIdMap(dir, idMap)
    const tags = {}
    for (const n of nodes) for (const t of n.tags || []) (tags[t] ??= []).push({ id: n.id, shard: idMap[n.id] })
    await saveTags(dir, tags)
    const wordsIndex = await rebuildWordsIndex(dir, man, idMap)
    man.node_count = nodes.length
    await saveManifest(dir, man)
    const feat = await rebuildFeatures(dir, man, nodes)
    const det = await syncNodeDetails(dir, man, nodes)
    console.log(`rebuilt id_map.json (${Object.keys(idMap).length} ids) + tags_index.json (${Object.keys(tags).length} tags) + words_index.json (${Object.keys(wordsIndex).length} words) + features/ (${feat.features} folder(s), ${feat.changed} file(s) updated) + nodes/ (${det.moved} moved, ${det.kept} kept, ${det.removed} removed)`)
  })
}

// ponytail: regex AST-lite — no parser, matches common declaration shapes.
// The index is a lookup hint, not a guarantee; false positives are tolerated.
const JS_SYMBOL_RE = [
  /^[ \t]*(?:export\s+)?function\s+([A-Za-z_$][\w$]*)/,
  /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/,
  /^[ \t]*class\s+([A-Za-z_$][\w$]*)/,
  /^[ \t]*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\([^)]*\)\s*=>/,
]
const GO_SYMBOL_RE = [
  /^[ \t]*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
]
const PY_SYMBOL_RE = [
  /^[ \t]*def\s+([A-Za-z_]\w*)/,
  /^[ \t]*class\s+([A-Za-z_]\w*)/,
]
const SYMBOL_EXT = {}
for (const e of ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs']) SYMBOL_EXT[e] = JS_SYMBOL_RE
SYMBOL_EXT.go = GO_SYMBOL_RE
SYMBOL_EXT.py = PY_SYMBOL_RE
const SYMBOL_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache', '.bun', '.venv', 'venv', '.yarn'])

// M9: index repo symbols (function/class/const names) into symbol_index.json.
// Idempotent — re-running just rewrites the file. Uses --depth/--target.
async function scanSymbols(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const root = resolve(dirname(dir))
  const rootReal = existsSync(root) ? realpathSync(root) : root
  const depth = Math.max(1, parseInt(opts.depth, 10) || 1)
  const targetArg = opts.target ? resolve(root, opts.target) : root
  const targetReal = existsSync(targetArg) ? realpathSync(targetArg) : targetArg
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) { fail(`FAIL: --target outside project: ${opts.target}`); return }

  const index = {}
  let fileCount = 0
  async function walk(p, d) {
    if (d > depth) return
    let entries
    try { entries = await readdir(p, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const rel = relative(root, join(p, e.name))
      if (rel === 'atlas') continue
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        if (SYMBOL_SKIP_DIRS.has(e.name)) continue
        if (d < depth) await walk(join(p, e.name), d + 1)
        continue
      }
      const ext = e.name.split('.').pop().toLowerCase()
      const res = SYMBOL_EXT[ext]
      if (!res) continue
      const fp = join(p, e.name)
      try {
        const st = await statFile(fp)
        if (st.size > 1 * 1024 * 1024) continue
        const lines = (await readFile(fp, 'utf8')).split('\n')
        fileCount++
        for (let i = 0; i < lines.length; i++) {
          for (const r of res) {
            const m = r.exec(lines[i])
            if (m) {
              const name = m[1]
              const key = `${rel}:${i + 1}`
              if (!index[name]) index[name] = new Set()
              index[name].add(key)
            }
          }
        }
      } catch { /* unreadable, skip */ }
    }
  }
  await walk(targetArg, 1)

  const out = {}
  for (const [sym, set] of Object.entries(index)) out[sym] = [...set].sort()
  await writeFile(join(dir, 'symbol_index.json'), JSON.stringify(out, null, 2) + '\n')
  console.log(`symbols indexed: ${Object.keys(out).length} symbols in ${fileCount} files`)
}

// Walk the repo by code (not by AI guesswork) and record structure as nodes.
// Directories -> feature, files -> task. Skips vcs/deps/build dirs + atlas/.
// Idempotent: already-recorded paths are skipped, so re-running just fills gaps.
async function scan(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  if (opts.symbols) { await scanSymbols(dir, opts); return }
  const root = resolve(dirname(dir))
  const rootReal = existsSync(root) ? realpathSync(root) : root
  const depth = Math.max(1, parseInt(opts.depth, 10) || 1)
  const targetArg = opts.target ? resolve(root, opts.target) : root
  const targetReal = existsSync(targetArg) ? realpathSync(targetArg) : targetArg
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) { fail(`FAIL: --target outside project: ${opts.target}`); return }

  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.cache', '.bun', '.venv', 'venv', '.yarn'])
  const SKIP_FILES = new Set(['package-lock.json', 'yarn.lock', 'bun.lockb', '.DS_Store'])
  // Secrets / env never become graph nodes.
  const SKIP_NAMES_RE = /(^\.env|[-_.]env[-_.]|token|secret|\.pem$|\.key$|credentials|telemetry-|\.env\.)/
  const hits = []

  async function walk(p, d) {
    if (d > depth) return
    let entries
    try { entries = await readdir(p, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    for (const e of entries) {
      const rel = relative(root, join(p, e.name))
      if (rel === 'atlas') continue
      if (e.isSymbolicLink()) continue
      if (SKIP_NAMES_RE.test(e.name)) continue
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        hits.push({ rel, type: 'feature', status: 'active', tags: ['scan'] })
        if (d < depth) await walk(join(p, e.name), d + 1)
      } else if (!SKIP_FILES.has(e.name)) {
        const isMd = e.name.endsWith('.md')
        // Docs already carry a title: read the first heading so the node is
        // searchable by meaning (e.g. "PRD"), not just by path. Skip huge
        // files (guarded by stat) so a multi-MB dump can't eat the scan.
        let desc = rel
        if (isMd) {
          try {
            const st = await statFile(join(p, e.name))
            if (st.size > 1 * 1024 * 1024) { desc = `${rel} — (large file, unread)` }
            else {
              const head = (await readFile(join(p, e.name), 'utf8')).split('\n').find((l) => /^#\s/.test(l))
              if (head) desc = `${rel} — ${head.replace(/^#\s*/, '').trim()}`
            }
          } catch { /* unreadable, keep path */ }
        }
        hits.push({ rel, type: isMd ? 'feature' : 'task', status: 'active', tags: ['scan'], desc })
      }
    }
  }
  await walk(targetArg, 1)

  if (!hits.length) { console.log('scan: nothing to map'); return }

  // Reconcile: match by bare path across ALL nodes so a file already mapped
  // by ingest (tag #ingest) isn't re-created as a duplicate scan node. Only
  // #scan nodes get their summary updated, so ingest summaries survive.
  const { nodes } = await allNodes(dir, manifest)
  const byPath = new Map()
  for (const n of nodes) {
    if (!n.summary) continue
    const key = n.summary.split(' — ')[0]
    if (!byPath.has(key)) byPath.set(key, n)
  }
  const fresh = hits.filter((h) => !byPath.has(h.rel))
  const dirty = hits.filter((h) => {
    const old = byPath.get(h.rel)
    return old && (old.tags || []).includes('scan') && old.summary !== (h.desc || h.rel).slice(0, LIMITS.MAX_SUMMARY_CHARS)
  })
  if (!fresh.length && !dirty.length) { console.log(`scan: up to date (${byPath.size} paths already mapped)`); return }

  // Anchor: prefer an existing scan node so the map tree stays coherent; else
  // any existing node. If the graph is empty the first fresh node is the seed
  // (only edge-less node), rest connect to it.
  const anchor = nodes.find((n) => (n.tags || []).includes('scan'))?.id ?? nodes[0]?.id ?? null

  // ponytail: scan nodes connect to their nearest ancestor directory node, not
  // one root anchor. Star-anchoring every scanned path to the first scan node
  // is what produced the 87% single-node fanout in large repos.
  // pathToId maps rel path -> node id (existing + freshly scanned).
  const pathToId = new Map()
  for (const [rel, n] of byPath) pathToId.set(rel, n.id)
  const parentAnchor = (rel) => {
    let cur = rel
    while (cur.includes('/')) {
      cur = cur.slice(0, cur.lastIndexOf('/'))
      if (pathToId.has(cur)) return pathToId.get(cur)
    }
    return anchor
  }

  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const idMap = await loadIdMap(dir)
    const ids = idMap ? Object.keys(idMap) : null
    // Update summaries of existing nodes whose heading changed.
    for (const h of dirty) {
      const old = byPath.get(h.rel)
      if (!old || !idMap || idMap[old.id] === undefined) continue
      const shardNum = idMap[old.id]
      const s = await loadShard(dir, shardNum)
      const idx = s.nodes.findIndex((x) => x.id === old.id)
      if (idx === -1) continue
      s.nodes[idx] = { ...s.nodes[idx], summary: (h.desc || h.rel).slice(0, LIMITS.MAX_SUMMARY_CHARS) }
      await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(s, null, 2) + '\n')
      console.log(`updated ${old.id} summary: ${(h.desc || h.rel).slice(0, LIMITS.MAX_SUMMARY_CHARS)}`)
    }
    let firstId = null
    for (let i = 0; i < fresh.length; i++) {
      const h = fresh[i]
      const prefix = PREFIX[h.type]
      const id = nextId(man, prefix, ids)
      if (ids) ids.push(id)
      if (firstId === null) firstId = id
      const pa = parentAnchor(h.rel)
      const conn = pa
        ? [{ id: pa, type: 'relates' }]
        : i === 0 ? [] : [{ id: firstId, type: 'relates' }]
      pathToId.set(h.rel, id)
      const node = { id, type: h.type, status: h.status, date: today(), time: nowTime(), tags: h.tags, summary: (h.desc || h.rel).slice(0, LIMITS.MAX_SUMMARY_CHARS), conn }
      const shardNum = man.active_shard
      const shard = await loadShard(dir, shardNum)
      shard.nodes.push(node)
      await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(shard, null, 2) + '\n')
      man.node_count++
      if (shard.nodes.length >= LIMITS.MAX_NODES_PER_SHARD) {
        man.active_shard++
        await writeFile(join(dir, `index.${man.active_shard}.json`), JSON.stringify({ shard: man.active_shard, nodes: [] }, null, 2) + '\n')
      }
      if (idMap) { idMap[id] = shardNum; await saveIdMap(dir, idMap) }
      const tagsIndex = await loadTags(dir)
      for (const t of h.tags) (tagsIndex[t] ??= []).push({ id, shard: shardNum })
      await saveTags(dir, tagsIndex)
      console.log(`scanned ${id} [${h.type}] ${h.rel}`)
    }
    await saveManifest(dir, man)
  })
}

// Read AGENTS.md / CLAUDE.md (and any markdown doc) and turn their headings
// and structured lines into knowledge nodes. Idempotent by summary, so
// re-running after editing the docs fills gaps without duplicating.
async function ingest(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const root = resolve(dirname(dir))
  // Root *.md (AGENTS.md, CLAUDE.md, README.md, ...) + docs/**/*.md, recursive.
  const files = new Set()
  try {
    for (const e of await readdir(root, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith('.md')) files.add(join(root, e.name))
    }
  } catch { /* unreadable root */ }
  const docsDir = join(root, 'docs')
  async function walkDocs(p) {
    let entries
    try { entries = await readdir(p, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const f = join(p, e.name)
      if (e.isDirectory()) await walkDocs(f)
      else if (e.name.endsWith('.md')) files.add(f)
    }
  }
  if (existsSync(docsDir)) await walkDocs(docsDir)
  if (!files.size) { console.log('ingest: no AGENTS.md/CLAUDE.md/docs found'); return }

  // Gather candidate knowledge lines: headings + structured rule lines.
  const hits = [] // { rel, type, summary, tags }
  const envRe = /[A-Z][A-Z0-9_]{2,}/
  const banRe = /\b(dilarang|jangan|never|must not|do not|forbidden|DILARANG|JANGAN)\b/i
  for (const f of files) {
    const rel = relative(root, f)
    const text = await readFile(f, 'utf8')
    const lines = text.split('\n')
    let inCode = false
    for (const line of lines) {
      if (/^\s*```/.test(line)) { inCode = !inCode; continue }
      if (inCode) continue
      const t = line.trim()
      if (!t) continue
      if (/^#{1,3}\s/.test(t)) {
        hits.push({ rel, type: 'feature', tags: ['ingest'], summary: `${rel} — ${t.replace(/^#{1,3}\s*/, '')}` })
      } else if (/^[-*]\s+/.test(t) && (envRe.test(t) || banRe.test(t))) {
        const isBan = banRe.test(t)
        hits.push({ rel, type: isBan ? 'negative' : 'decision', tags: ['ingest'], summary: `${rel}: ${t.replace(/^[-*]\s+/, '')}` })
      }
    }
  }

  if (!hits.length) { console.log('ingest: nothing to extract'); return }

  // Dedup by summary; reuse existing nodes (idempotent).
  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const idMap = await loadIdMap(dir)
    const ids = idMap ? Object.keys(idMap) : null
    const { nodes } = await allNodes(dir, man)
    const seen = new Set(nodes.map((n) => n.summary))
    const fresh = hits.filter((h) => !seen.has(h.summary))
    if (!fresh.length) { console.log(`ingest: up to date (${seen.size} knowledge nodes already mapped)`); return }
    // Anchor to an existing node (or the first fresh node becomes the seed).
    const anchor = nodes.find((n) => (n.tags || []).includes('ingest'))?.id ?? nodes[0]?.id ?? null
    let firstId = null
    for (let i = 0; i < fresh.length; i++) {
      const h = fresh[i]
      const prefix = PREFIX[h.type]
      const id = nextId(man, prefix, ids)
      if (ids) ids.push(id)
      if (firstId === null) firstId = id
      const conn = anchor
        ? [{ id: anchor, type: 'relates' }]
        : i === 0 ? [] : [{ id: firstId, type: 'relates' }]
      const node = { id, type: h.type, status: 'active', date: today(), time: nowTime(), tags: h.tags, summary: h.summary.slice(0, LIMITS.MAX_SUMMARY_CHARS), conn }
      const shardNum = man.active_shard
      const shard = await loadShard(dir, shardNum)
      shard.nodes.push(node)
      await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(shard, null, 2) + '\n')
      man.node_count++
      if (shard.nodes.length >= LIMITS.MAX_NODES_PER_SHARD) {
        man.active_shard++
        await writeFile(join(dir, `index.${man.active_shard}.json`), JSON.stringify({ shard: man.active_shard, nodes: [] }, null, 2) + '\n')
      }
      if (idMap) { idMap[id] = shardNum; await saveIdMap(dir, idMap) }
      const tagsIndex = await loadTags(dir)
      for (const t of h.tags) (tagsIndex[t] ??= []).push({ id, shard: shardNum })
      await saveTags(dir, tagsIndex)
      console.log(`ingested ${id} [${h.type}] ${h.summary}`)
    }
    await saveManifest(dir, man)
  })
}

// Parse --filter "type=task&status=done&tags=auto" into an AND predicate.
// Supported keys: type, status, id, prefix, tags (node must have ALL tags).
function parseFilter(raw) {
  if (!raw) return null
  const out = {}
  for (const part of String(raw).split('&')) {
    const sep = part.indexOf('=')
    if (sep === -1) continue
    const k = part.slice(0, sep).trim()
    const v = part.slice(sep + 1).trim()
    if (!k || !v) continue
    if (k === 'tags') out.tags = v.split(',').map((t) => t.trim()).filter(Boolean)
    else out[k] = v
  }
  return Object.keys(out).length ? out : null
}

// ponytail: linear scan over all shard nodes for filter matching — fine for ≤10k nodes.
function matchFilter(node, f) {
  if (!f) return true
  if (f.type && node.type !== f.type) return false
  if (f.status && node.status !== f.status) return false
  if (f.id && node.id !== f.id) return false
  if (f.prefix && !node.id.startsWith(f.prefix)) return false
  if (f.tags) {
    const have = new Set(node.tags || [])
    if (!f.tags.every((t) => have.has(t))) return false
  }
  return true
}

// Find the shard holding a node; prefer id_map (but verify), else scan all shards.
async function locateShard(dir, man, id, idMap) {
  const cand = idMap?.[id]
  if (cand !== undefined) {
    const s = await loadShard(dir, cand)
    if (!s.corrupt && s.nodes.some((x) => x.id === id)) return cand
  }
  for (let n = 0; n <= man.active_shard; n++) {
    const s = await loadShard(dir, n)
    if (s.corrupt) continue
    if (s.nodes.some((x) => x.id === id)) return n
  }
  return null
}

async function update(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const filter = parseFilter(opts.filter)
  const id = opts._id
  if (!(filter || id)) { fail('FAIL: need --filter or an id (e.g. atlas update REQ-001 --status active)'); return }
  if (id && !isValidId(id)) { fail(`FAIL: invalid id "${id}" (expected e.g. BUS-001)`); return }
  if (opts.status && !STATUSES.includes(opts.status)) { fail(`FAIL: invalid --status "${opts.status}". Valid: ${STATUSES.join(', ')}`); return }
  if (!opts.status && !opts.summary && !opts.tags && !opts.dryRun) { fail('FAIL: nothing to update (--status/--summary/--tags required)'); return }
  if (opts.summary && opts.summary.length > LIMITS.MAX_SUMMARY_CHARS) { fail(`FAIL: --summary ${opts.summary.length} chars > limit ${LIMITS.MAX_SUMMARY_CHARS}`); return }
  const newTags = opts.tags ? [...new Set(opts.tags.split(',').map((t) => t.trim()).filter(Boolean))] : null

  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const idMap = await loadIdMap(dir)
    const { nodes: all } = await allNodes(dir, man)
    const targets = filter
      ? all.filter((n) => matchFilter(n, filter)).map((n) => ({ node: n, shardNum: null }))
      : all.filter((n) => n.id === id).map((n) => ({ node: n, shardNum: null }))
    if (opts.dryRun) {
      console.log(`dry-run: ${targets.length} node(s) match`)
      for (const t of targets.slice(0, 5)) console.log(`  ${t.node.id}`)
      return
    }
    if (!targets.length) {
      if (filter) { console.log('no nodes match filter'); return }
      fail(`FAIL: node ${id} not found`); return
    }
    for (const t of targets) t.shardNum = await locateShard(dir, man, t.node.id, idMap)
    const wIdx = await loadWordsIndex(dir)
    const wordsActive = !!(wIdx && Object.keys(wIdx).length)

    for (const t of targets) {
      if (opts.status) t.node.status = opts.status
      if (opts.summary) t.node.summary = opts.summary
      if (newTags) {
        const removed = (t.node.tags || []).filter((x) => !newTags.includes(x))
        const added = newTags.filter((x) => !(t.node.tags || []).includes(x))
        t.node.tags = newTags
        t._removed = removed
        t._added = added
      }
      if (wordsActive && (opts.summary || newTags)) {
        removeNodeFromWords(wIdx, t.node.id)
        indexNodeWords(wIdx, t.node, t.shardNum)
      }
    }

    const byShard = new Map()
    for (const t of targets) {
      if (t.shardNum === null) continue
      const list = byShard.get(t.shardNum) || []
      list.push(t)
      byShard.set(t.shardNum, list)
    }
    for (const [shardNum, list] of byShard) {
      const s = await loadShard(dir, shardNum)
      if (s.corrupt) continue
      for (const t of list) {
        const idx = s.nodes.findIndex((x) => x.id === t.node.id)
        if (idx !== -1) s.nodes[idx] = t.node
      }
      await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(s, null, 2) + '\n')
    }

    if (newTags) {
      const tagsIndex = await loadTags(dir)
      for (const t of targets) {
        for (const tag of t._removed || []) {
          tagsIndex[tag] = (tagsIndex[tag] || []).filter((e) => (typeof e === 'string' ? e : e.id) !== t.node.id)
          if (!tagsIndex[tag].length) delete tagsIndex[tag]
        }
        for (const tag of t._added || []) {
          ;(tagsIndex[tag] ??= []).push({ id: t.node.id, shard: t.shardNum })
        }
      }
      await saveTags(dir, tagsIndex)
    }

    if (wordsActive && (opts.summary || newTags)) await saveWordsIndex(dir, wIdx)
    await syncFeatures(dir, man)

    for (const t of targets) console.log(`updated ${t.node.id} (status=${opts.status || '-'}${newTags ? `, tags=${newTags.join(',')}` : ''})`)
  })
}

// Remove a node: drop it from its shard, id_map, tags_index, and nodes/*.md.
// Refuses when other nodes still reference it unless --force.
async function deleteNode(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const filter = parseFilter(opts.filter)
  const id = opts._id
  if (!(filter || id)) { fail('FAIL: need --filter or an id (e.g. atlas delete TASK-001 --force)'); return }
  if (id && !isValidId(id)) { fail(`FAIL: invalid id "${id}" (expected e.g. BUG-001)`); return }
  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const idMap = await loadIdMap(dir)
    const wIdx = await loadWordsIndex(dir)
    const wordsActive = !!(wIdx && Object.keys(wIdx).length)
    const { nodes: all } = await allNodes(dir, man)
    const targets = filter
      ? all.filter((n) => matchFilter(n, filter)).map((n) => n.id)
      : all.filter((n) => n.id === id).map((n) => n.id)
    if (opts.dryRun) {
      console.log(`dry-run: ${targets.length} node(s) match`)
      for (const t of targets.slice(0, 5)) console.log(`  ${t}`)
      return
    }
    if (!targets.length) {
      if (filter) { console.log('no nodes match filter'); return }
      fail(`FAIL: node ${id} not found`); return
    }
    const targetSet = new Set(targets)
    const refs = all.filter((n) => !targetSet.has(n.id) && (n.conn || []).some((c) => targetSet.has(c.id)))
    if (refs.length && !opts.force) {
      fail(`FAIL: ${targets.join(', ')} referenced by ${refs.map((r) => r.id).join(', ')}. Use --force to delete anyway.`)
      return
    }
    // With --force, strip the deleted ids from other nodes' edges so the
    // graph stays consistent (no dangling refs that trip `check`).
    if (refs.length && opts.force) {
      for (let n = 0; n <= man.active_shard; n++) {
        const s = await loadShard(dir, n)
        if (s.corrupt) continue
        let dirty = false
        for (const x of s.nodes) {
          if (targetSet.has(x.id)) continue
          const before = (x.conn || []).length
          x.conn = (x.conn || []).filter((c) => !targetSet.has(c.id))
          if (x.conn.length !== before) dirty = true
        }
        if (dirty) await writeFile(join(dir, `index.${n}.json`), JSON.stringify(s, null, 2) + '\n')
      }
    }
    // ponytail: warn-only. delete --force intentionally orphans any node whose
    // only conn(s) pointed at the deleted node(s). Not a bug — user asked for
    // it. Just flag so they can re-link manually (check will fail until then).
    const orphaned = all.filter((n) => !targetSet.has(n.id) && (n.conn || []).length > 0 && (n.conn || []).every((c) => targetSet.has(c.id)))
    if (orphaned.length) {
      console.log(`WARN: delete --force left ${orphaned.length} orphan node(s) (0 conn, not seed): ${orphaned.map((n) => n.id).join(', ')}. Re-link or archive manually; atlas check will fail.`)
    }
    // Remove from shards.
    for (let n = 0; n <= man.active_shard; n++) {
      const s = await loadShard(dir, n)
      if (s.corrupt) continue
      const before = s.nodes.length
      s.nodes = s.nodes.filter((x) => !targetSet.has(x.id))
      if (s.nodes.length !== before) await writeFile(join(dir, `index.${n}.json`), JSON.stringify(s, null, 2) + '\n')
    }
    // Remove from id_map.
    if (idMap) {
      for (const t of targets) delete idMap[t]
      await saveIdMap(dir, idMap)
    }
    // Remove from tags_index.
    const tagsIndex = await loadTags(dir)
    for (const t of Object.keys(tagsIndex)) {
      tagsIndex[t] = tagsIndex[t].filter((e) => !targetSet.has(typeof e === 'string' ? e : e.id))
      if (!tagsIndex[t].length) delete tagsIndex[t]
    }
    await saveTags(dir, tagsIndex)
    // Remove from words_index (only when active/rebuilt).
    if (wordsActive) {
      for (const t of targets) removeNodeFromWords(wIdx, t)
      await saveWordsIndex(dir, wIdx)
    }
    // Remove detail files (flat or grouped).
    for (const t of targets) { const p = await findNodeDetail(dir, t, man); await rm(p, { force: true }) }
    // Fix node_count.
    man.node_count = Math.max(0, man.node_count - targets.length)
    await saveManifest(dir, man)
    await syncFeatures(dir, man)
    for (const t of targets) console.log(`deleted ${t}`)
  })
}

// M4: prune noise. Archive (status -> archived), never delete. Only touches
// type=task + status=done + leaf (nothing references it) nodes that are either
// old (>= --days, default 90) or pure #auto noise. Never archives the seed node.
// ponytail: linear scan, fine for <=10k nodes. --force bypasses seed guard.
async function prune(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const days = Number.isFinite(parseInt(opts.days, 10)) ? parseInt(opts.days, 10) : 90
  await withLock(dir, async () => {
    const man = await loadManifest(dir)
    const { nodes: all, corrupt } = await allNodes(dir, man)
    if (corrupt.length) console.error(`WARN: skipping corrupt shard file(s): ${corrupt.join(', ')}. Run: atlas check`)
    const referencedBy = new Set()
    for (const n of all) for (const c of n.conn || []) referencedBy.add(c.id)
    const edgeLessCount = all.filter((n) => !(Array.isArray(n.conn) && n.conn.length > 0)).length
    const daysBetween = (d) => Math.floor((new Date(today() + 'T00:00:00') - new Date(d + 'T00:00:00')) / 86400000)
    const isOld = (n) => daysBetween(n.date) >= days
    // ponytail: v5 checked tags === ['auto'] only, so `auto,verify` nodes
    // (1.085 in sa7tein-pwa) were never pruned. Any task/done/leaf carrying
    // the auto tag is machine noise regardless of sibling tags.
    const isAutoOnly = (n) => Array.isArray(n.tags) && n.tags.includes('auto')
    const isLeaf = (n) => !referencedBy.has(n.id)
    const isSeed = (n) => (n.conn || []).length === 0 && edgeLessCount === 1

    const targets = []
    let aCount = 0, bCount = 0
    for (const n of all) {
      if (n.type !== 'task' || n.status !== 'done') continue
      if (!isLeaf(n)) continue
      if (isSeed(n) && !opts.force) continue
      // M4: two independent criteria — (a) old task-done-leaf, (b) auto-only
      // done-leaf with NO age requirement. Either one archives.
      const critA = isOld(n)
      const critB = isAutoOnly(n)
      if (!critA && !critB) continue
      if (critA) aCount++
      if (critB) bCount++
      targets.push(n)
    }

    if (opts.dryRun) {
      console.log(`dry-run: would archive ${targets.length} node(s)`)
      for (const t of targets) console.log(`  ${t.id} [${t.type}/${t.status}] ${t.summary}`)
      console.log(`prune plan: ${targets.length} nodes (a: ${aCount} task-done-old, b: ${bCount} auto-noise). dry-run: no changes written`)
      return
    }

    if (!targets.length) { console.log('prune: nothing to archive'); return }

    const idMap = await loadIdMap(dir)
    const byShard = new Map()
    for (const t of targets) {
      const sh = await locateShard(dir, man, t.id, idMap)
      if (sh === null) continue
      const list = byShard.get(sh) || []
      list.push(t.id)
      byShard.set(sh, list)
    }
    for (const [shardNum, ids] of byShard) {
      const s = await loadShard(dir, shardNum)
      if (s.corrupt) continue
      for (const x of s.nodes) if (ids.includes(x.id)) x.status = 'archived'
      await writeFile(join(dir, `index.${shardNum}.json`), JSON.stringify(s, null, 2) + '\n')
    }
    // ponytail: keep words_index in sync so query doesn't surface archived nodes
    const wordsIndex = await loadWordsIndex(dir)
    if (wordsIndex && Object.keys(wordsIndex).length > 0) {
      for (const t of targets) removeNodeFromWords(wordsIndex, t.id)
      await saveWordsIndex(dir, wordsIndex)
    }
    man.pruned_count = (man.pruned_count || 0) + targets.length
    man.last_prune_at = today()
    await saveManifest(dir, man)
    await syncFeatures(dir, man)
    console.log(`pruned ${targets.length} nodes (a: ${aCount} task-done-old, b: ${bCount} auto-noise)`)
  })
}

// Edit a node's detail file in $EDITOR. Creates nodes/{ID}.md if absent
// (seeded with the node summary), opens the editor, then enforces the line
// limit. ponytail: spawnSync blocking is fine for a CLI editor — no async.
async function edit(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const id = opts._id
  if (!isValidId(id)) { fail(`FAIL: invalid id "${id}" (expected e.g. BUG-001)`); return }
  const { nodes } = await allNodes(dir, manifest)
  const node = nodes.find((x) => x.id === id)
  if (!node) { fail(`FAIL: node ${id} not found`); return }
  let filePath = await findNodeDetail(dir, id, manifest)
  if (!existsSync(filePath)) {
    await writeNodeDetail(dir, manifest, node, `# ${id}\n\n${node.summary}\n`)
    filePath = await findNodeDetail(dir, id, manifest)
  }
  const editor = process.env.EDITOR || (existsSync('/usr/bin/vi') ? 'vi' : 'nano')
  const r = spawnSync(editor, [filePath], { stdio: 'inherit' })
  if (r.status !== 0) { fail(`FAIL: editor exited with status ${r.status}`); return }
  const text = await readFile(filePath, 'utf8')
  const lines = text.trimEnd().split('\n').length
  if (lines > LIMITS.MAX_MD_LINES) { fail(`FAIL: node file ${lines} lines > limit ${LIMITS.MAX_MD_LINES}`); return }
  console.log(`edited ${id} (${lines} lines)`)
}

// M10: cluster active (non-archived) nodes by topic. Topic = best tag
// (node.tags[0]) else first summary word stripped of stopwords. Read-only.
// ponytail: naive clustering — one key per node, no merge/similarity. Fine for
// <1k nodes; upgrade to a real topic model if the grouping stops being useful.
const STOPWORDS = new Set(['the', 'a', 'an', 'for', 'with', 'auto'])
async function cluster(dir) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  if (corrupt.length) console.error(`WARN: skipping corrupt shard file(s): ${corrupt.join(', ')}. Run: atlas check`)
  const active = nodes.filter((n) => n.status !== 'archived')
  const topics = new Map()
  for (const n of active) {
    let topic
    if (Array.isArray(n.tags) && n.tags.length && n.tags[0]) topic = String(n.tags[0])
    else {
      const first = String(n.summary || '').trim().split(/\s+/)[0].toLowerCase()
      topic = STOPWORDS.has(first) ? 'other' : (first || 'other')
    }
    if (!topics.has(topic)) topics.set(topic, [])
    topics.get(topic).push(n.id)
  }
  if (!topics.size) { console.log('cluster: no active nodes'); return }
  const sorted = [...topics.entries()].sort((a, b) => b[1].length - a[1].length)
  console.log(`cluster: ${active.length} active nodes / ${sorted.length} topic(s)`)
  const w = Math.max(...sorted.map(([t]) => t.length), 10)
  for (const [topic, ids] of sorted) {
    console.log(`  ${String(ids.length).padStart(3)}  ${topic.padEnd(w)} ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` +${ids.length - 5}` : ''}`)
  }
}

// Dump the whole graph as one JSON document (backup / portability).
async function exportGraph(dir, opts) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/ not initialized. Run: atlas init'); return }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  if (corrupt.length) { fail(`FAIL: cannot export with corrupt shard(s): ${corrupt.join(', ')}. Run: atlas check`); return }
  if (opts.stats) {
    const byType = {}
    const byStatus = {}
    for (const n of nodes) {
      byType[n.type] = (byType[n.type] || 0) + 1
      byStatus[n.status] = (byStatus[n.status] || 0) + 1
    }
    const fmt = (o) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join(' ')
    console.log(`total=${nodes.length} shards=${(manifest.active_shard ?? 0) + 1}`)
    console.log(`by-type:   ${fmt(byType)}`)
    console.log(`by-status: ${fmt(byStatus)}`)
    return
  }
  const out = JSON.stringify({ version: 1, exported: new Date().toISOString(), manifest, nodes }, null, 2) + '\n'
  if (opts.file) {
    await writeFile(opts.file, out)
    console.log(`exported ${nodes.length} nodes to ${opts.file}`)
  } else {
    process.stdout.write(out)
  }
}

// Explicit migration runner: `atlas migrate [dir]`. Reads manifest raw (not
// via loadManifest, which would auto-migrate and hide the from->to), runs
// pending migrations under the lock, prints progress.
async function migrate(dir) {
  const f = join(dir, 'manifest.json')
  if (!existsSync(f)) { fail('FAIL: atlas/manifest.json missing. Run: atlas init'); return }
  const m = tryParseJson(await readFile(f, 'utf8'))
  if (!m || typeof m !== 'object') { fail('FAIL: atlas/manifest.json unparsable'); return }
  if (schemaOf(m) >= SCHEMA_VERSION) { console.log(`schema up to date (${schemaOf(m)})`); return }
  await withLock(dir, async () => {
    const mm = tryParseJson(await readFile(f, 'utf8'))
    if (!mm || typeof mm !== 'object') return
    const r = await applyMigrations(dir, mm)
    console.log(`schema ${r.from} → ${r.to}`)
  })
}

async function check(dir, opts = {}) {
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/manifest.json missing. Run: atlas init'); return }
  const errors = []
  const corrupt = []
  const all = []
  const expectedMap = {}
  for (let n = 0; n <= manifest.active_shard; n++) {
    const f = join(dir, `index.${n}.json`)
    if (!existsSync(f)) { errors.push(`index.${n}.json missing (manifest.active_shard=${manifest.active_shard}). Run: atlas rebuild`); continue }
    const s = await loadShard(dir, n)
    if (s.corrupt) { corrupt.push(f); errors.push(`${f}: unparsable JSON`); continue }
    all.push(...s.nodes)
    for (const node of s.nodes) if (node && node.id) expectedMap[node.id] = n
  }
  const diskFiles = await readdir(dir)
  for (const f of diskFiles) {
    const m = /^index\.(\d+)\.json$/.exec(f)
    if (m && Number(m[1]) > manifest.active_shard) errors.push(`${f}: orphan shard beyond active_shard. Run: atlas rebuild`)
  }
  if (corrupt.length) console.error(`WARN: ${corrupt.length} corrupt shard(s), skipped from node checks`)

  const ids = new Set()
  const edgeLess = all.filter((n) => n && !(Array.isArray(n.conn) && n.conn.length > 0))
  const seedOk = edgeLess.length === 1 || all.length === 1

  for (const n of all) {
    if (!n || typeof n !== 'object' || typeof n.id !== 'string') { errors.push('node must be an object with string id'); continue }
    if (ids.has(n.id)) errors.push(`${n.id}: duplicate node id`)
    ids.add(n.id)
    if (!isValidId(n.id)) errors.push(`${n.id}: invalid id format (expected e.g. REQ-001)`)
    if (!TYPES.includes(n.type)) errors.push(`${n.id}: unknown type "${n.type}"`)
    if (!STATUSES.includes(n.status)) errors.push(`${n.id}: invalid/missing status "${n.status}"`)
    if (!n.date || !/^\d{4}-\d{2}-\d{2}$/.test(n.date)) errors.push(`${n.id}: missing/invalid date "${n.date}"`)
    if (n.time !== undefined && !/^\d{2}:\d{2}:\d{2}$/.test(n.time)) errors.push(`${n.id}: invalid time "${n.time}"`)
    if (!n.summary) errors.push(`${n.id}: missing summary`)
    else if (n.summary.length > LIMITS.MAX_SUMMARY_CHARS) errors.push(`${n.id}: summary ${n.summary.length} chars > ${LIMITS.MAX_SUMMARY_CHARS}`)
    if (!Array.isArray(n.conn) || n.conn.length === 0) {
      if (!seedOk) errors.push(`${n.id}: orphan node (no conn)`)
    }
    const seen = new Set()
    for (const c of n.conn || []) {
      if (!c || typeof c !== 'object' || typeof c.id !== 'string') { errors.push(`${n.id}: conn entry must be object with id`); continue }
      if (c.id === n.id) errors.push(`${n.id}: self-loop conn -> itself`)
      const key = `${c.id}:${c.type}`
      if (seen.has(key)) errors.push(`${n.id}: duplicate conn -> ${key}`)
      seen.add(key)
      if (!ids.has(c.id) && !all.some((x) => x.id === c.id)) errors.push(`${n.id}: conn -> missing node ${c.id}`)
      if (!CONN_TYPES.includes(c.type)) errors.push(`${n.id}: conn type "${c.type}" invalid`)
    }
    if (!Array.isArray(n.tags)) errors.push(`${n.id}: tags must be array`)
  }

  const tagsIndex = await loadTags(dir)
  const tagEntries = (e) => (typeof e === 'string' ? { id: e } : e)
  for (const [tag, list] of Object.entries(tagsIndex)) {
    if (!Array.isArray(list)) { errors.push(`tags_index["${tag}"] must be array`); continue }
    for (const e of list) {
      const { id } = tagEntries(e)
      const node = all.find((x) => x && x.id === id)
      if (!node) errors.push(`tags_index["${tag}"] -> missing node ${id}`)
      else if (!(Array.isArray(node.tags) && node.tags.includes(tag))) errors.push(`node ${id} missing tag "${tag}" back-referenced in tags_index`)
    }
  }
  for (const n of all) {
    for (const t of n.tags || []) {
      if (!Array.isArray(tagsIndex[t]) || !tagsIndex[t].some((e) => tagEntries(e).id === n.id)) errors.push(`${n.id}: tag "${t}" missing from tags_index`)
    }
  }

  const idMap = await loadIdMap(dir)
  if (idMap === null) errors.push('id_map.json missing. Run: atlas rebuild')
  else {
    for (const [id, sh] of Object.entries(idMap)) {
      if (expectedMap[id] === undefined) errors.push(`id_map: ${id} -> missing node`)
      else if (expectedMap[id] !== sh) errors.push(`id_map: ${id} -> shard ${sh}, actual ${expectedMap[id]}. Run: atlas rebuild`)
    }
    for (const [id, sh] of Object.entries(expectedMap)) {
      if (idMap[id] === undefined) errors.push(`id_map: missing ${id} (shard ${sh}). Run: atlas rebuild`)
    }
  }

  if (manifest.node_count !== all.length) errors.push(`manifest.node_count=${manifest.node_count}, actual ${all.length}. Run: atlas rebuild`)

  const nodeDetailFiles = await listNodeDetailFiles(dir)
  const nodeFiles = nodeDetailFiles.map((e) => e.rel)
  const detailById = new Map()
  for (const e of nodeDetailFiles) {
    if (detailById.has(e.id)) errors.push(`node file ${e.rel}: duplicate detail for ${e.id}`)
    detailById.set(e.id, e)
  }
  for (const e of nodeDetailFiles) {
    if (!ids.has(e.id)) errors.push(`node file ${e.rel}: id not in index`)
    const st = await statFile(e.abs)
    if (st.size === 0) continue
    const lines = (await readFile(e.abs, 'utf8')).trimEnd().split('\n').length
    if (lines > LIMITS.MAX_MD_LINES) errors.push(`${e.rel}: ${lines} lines > ${LIMITS.MAX_MD_LINES}`)
  }

  for (let n = 0; n <= manifest.active_shard; n++) {
    const s = await loadShard(dir, n)
    if (s.nodes.length > LIMITS.MAX_NODES_PER_SHARD) errors.push(`index.${n}.json: ${s.nodes.length} nodes > ${LIMITS.MAX_NODES_PER_SHARD}`)
  }

  // ── Quality gates (schema v6) ────────────────────────────────────────────
  // Structural checks above keep the graph readable; these keep it honest.
  // A graph can be 100% valid JSON and still be an unusable log dump.
  const warnings = []
  const active = all.filter((n) => n && n.status !== 'archived')
  const activeAuto = active.filter((n) => Array.isArray(n.tags) && n.tags.includes('auto'))
  const autoRatio = active.length ? activeAuto.length / active.length : 0

  if (autoRatio > LIMITS.QUALITY_AUTO_FAIL) {
    errors.push(`quality-auto-ratio: ${activeAuto.length}/${active.length} active nodes (${Math.round(autoRatio * 100)}%) are #auto noise > ${Math.round(LIMITS.QUALITY_AUTO_FAIL * 100)}%. Run: atlas prune --days 30`)
  } else if (autoRatio > LIMITS.QUALITY_AUTO_WARN) {
    warnings.push(`quality-auto-ratio: ${activeAuto.length}/${active.length} active nodes (${Math.round(autoRatio * 100)}%) are #auto noise > ${Math.round(LIMITS.QUALITY_AUTO_WARN * 100)}%`)
  }

  // One anchor swallowing the graph = degenerate edges, not a graph.
  // Count active-source edges only: archived noise is invisible to retrieval,
  // so it should not keep failing a graph that was already pruned.
  const fanout = new Map()
  let edgeTotal = 0
  for (const n of active) {
    for (const c of n?.conn || []) {
      if (!c || !c.id) continue
      fanout.set(c.id, (fanout.get(c.id) || 0) + 1)
      edgeTotal++
    }
  }
  // ponytail: skip tiny graphs — 1 edge of 1 is always 100%, not a degenerate hub.
  // Threshold is 60% FAIL / 30% WARN, not 5%: a feature hub legitimately owns a
  // large share of curated edges. Only a near-total star (all work pointing at
  // one node) is degenerate. Auto-sourced edges are ignored so old noise does
  // not keep a pruned graph red.
  if (edgeTotal >= 20) {
    for (const [id, count] of fanout) {
      if (count < 10) continue
      const ratio = count / edgeTotal
      if (ratio > LIMITS.QUALITY_FANOUT_FAIL) {
        errors.push(`quality-anchor-fanout: ${id} is target of ${count}/${edgeTotal} edges (${Math.round(100 * ratio)}%) > ${Math.round(LIMITS.QUALITY_FANOUT_FAIL * 100)}%. Re-anchor via: atlas context <file>`)
      } else if (ratio > LIMITS.QUALITY_FANOUT_WARN) {
        warnings.push(`quality-anchor-fanout: ${id} is target of ${count}/${edgeTotal} edges (${Math.round(100 * ratio)}%) > ${Math.round(LIMITS.QUALITY_FANOUT_WARN * 100)}% (hub; review anchoring)`)
      }
    }
  }

  // Junk summaries: shape-only log lines with no fact. Allowed only when the
  // detail file exists (so nothing is lost, get ID still shows the content).
  const junk = []
  for (const n of active) {
    if (typeof n.summary !== 'string') continue
    if (!JUNK_SUMMARY_RE.test(n.summary)) continue
    const hasDetail = detailById.has(n.id)
    if (!hasDetail) junk.push(n.id)
  }
  if (junk.length) {
    errors.push(`quality-summary: ${junk.length} active node(s) have log-line summary without nodes/{id}.md (e.g. ${junk.slice(0, 3).join(', ')}). Use --summary with one short fact or add --file`)
  }

  // words_index hygiene: token shapes that carry no retrieval signal.
  const wIdx = await loadWordsIndex(dir)
  if (wIdx && Object.keys(wIdx).length) {
    const badKeys = Object.keys(wIdx).filter((k) =>
      k.length < WORD_MIN_LEN || WORD_STOP.has(k) || /[|&<>]/.test(k) || !/[a-z]/.test(k) || /^[a-z]{2,}-\d+$/.test(k))
    if (badKeys.length) errors.push(`quality-index-stopwords: words_index has ${badKeys.length} junk key(s) (e.g. ${badKeys.slice(0, 3).join(', ')}). Run: atlas rebuild`)
  }

  // features-fresh: features/ is a derived view of active nodes. Stale lines
  // (archived/deleted ids), missing active nodes, or a missing features/ dir
  // mean the folder tree no longer matches the graph. `atlas rebuild` rewrites it.
  const expectedFeatureFiles = {}
  const fByFeature = new Map()
  for (const n of active) {
    if (!n || !n.id) continue
    const f = featureName(n, manifest)
    if (!fByFeature.has(f)) fByFeature.set(f, [])
    fByFeature.get(f).push(n)
  }
  for (const [feature, list] of fByFeature) {
    const files = featureFilesFor(feature, list)
    for (const [name, body] of Object.entries(files)) expectedFeatureFiles[`${feature}/${name}`] = body
  }
  const actualFeatureFiles = await listFeatureFiles(dir)
  const featDiffs = []
  for (const key of Object.keys(expectedFeatureFiles)) {
    if (actualFeatureFiles[key] === undefined) featDiffs.push(`missing ${key}`)
    else if (actualFeatureFiles[key] !== expectedFeatureFiles[key]) featDiffs.push(`stale ${key}`)
  }
  for (const key of Object.keys(actualFeatureFiles)) {
    if (expectedFeatureFiles[key] === undefined) featDiffs.push(`extra ${key}`)
  }
  if (featDiffs.length) {
    errors.push(`features-fresh: features/ is out of date (${featDiffs.length} file(s): ${featDiffs.slice(0, 3).join(', ')}). Run: atlas rebuild`)
  }

  // nodes-fresh: detail files under atlas/nodes/ must be grouped as
  // nodes/<feature>/<ID>.md for active nodes, and archived/unknown ids must
  // not keep a detail file. `atlas rebuild` migrates/removes them.
  const detailDiffs = []
  for (const e of nodeDetailFiles) {
    const node = active.find((n) => n && n.id === e.id)
    if (!node) { detailDiffs.push(`${e.rel} (archived/unknown)`); continue }
    const want = `${featureName(node, manifest)}/${e.id}.md`
    if (e.rel !== want) detailDiffs.push(`${e.rel} -> ${want}`)
  }
  if (detailDiffs.length) {
    errors.push(`nodes-fresh: atlas/nodes is out of date (${detailDiffs.length} file(s): ${detailDiffs.slice(0, 3).join(', ')}). Run: atlas rebuild`)
  }

  // Pending quality findings are WARN when --strict is off, FAIL when on.
  const failCount = errors.length + (opts?.strict ? warnings.length : 0)
  if (warnings.length) {
    console.error(`WARN: ${warnings.length} quality warning(s)${opts?.strict ? ' (strict: counted as failure)' : ''}`)
    for (const w of warnings) console.error(`  - ${w}`)
  }

  if (failCount) {
    console.error(`FAIL: ${failCount} issue(s)`)
    for (const e of errors) console.error(`  - ${e}`)
    if (opts.strict) for (const w of warnings) console.error(`  - ${w}`)
    process.exitCode = 1
  } else {
    console.log(`OK: ${all.length} nodes across ${manifest.active_shard + 1} shard(s), ${Object.keys(tagsIndex).length} tags, ${nodeFiles.length} node file(s), schema=${schemaOf(manifest)}`)
  }
}

// M10: verify = check + connector-integrity. Every conn {id,type} must point to
// an existing node id. Reports dangling refs count + example ids; exit 1 if any.
// Read-only.
async function verify(dir, opts = {}) {
  await check(dir, opts)
  const manifest = await loadManifest(dir)
  if (!manifest) { fail('FAIL: atlas/manifest.json missing. Run: atlas init'); return }
  const { nodes, corrupt } = await allNodes(dir, manifest)
  if (corrupt.length) { fail(`FAIL: cannot verify with corrupt shard(s): ${corrupt.join(', ')}. Run: atlas check`); return }
  const ids = new Set(nodes.map((n) => n.id))
  const dangling = []
  for (const n of nodes) {
    for (const c of n.conn || []) {
      if (c && c.id && !ids.has(c.id)) dangling.push({ from: n.id, to: c.id, type: c.type })
    }
  }
  if (dangling.length) {
    const examples = [...new Set(dangling.map((d) => d.to))].slice(0, 5)
    console.error(`FAIL: ${dangling.length} dangling connector(s)`)
    console.error(`  dangling id(s): ${examples.join(', ')}`)
    process.exitCode = 1
  } else {
    console.log(`connector integrity: OK (${nodes.length} nodes, 0 dangling)`)
  }
}

async function main(argv = process.argv) {
  const { cmd, opts, positional } = parseArgs(argv)
  if (cmd === '--version' || cmd === '-v') {
    // Prefer the embedded VERSION (works even from a bare skill copy with no
    // package.json); fall back to package.json if it disagrees.
    try {
      const root = findPkgRoot()
      const pkgV = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
      if (pkgV && pkgV !== VERSION) { console.log(pkgV); return }
    } catch { /* embedded VERSION below */ }
    console.log(VERSION)
    return
  }
  switch (cmd) {
    case 'setup': return setup()
    case 'init': return init(atlasDir(positional[positional.length - 1] ?? '.'))
    case 'ingest': return ingest(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'record': return record(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'feature': {
      const { dirArg, rest } = splitPos(positional)
      return featureCmd(atlasDir(dirArg), { ...opts, _name: rest[0] })
    }
    case 'context': {
      // `atlas context <filepath>` — a filepath that exists on disk must not be
      // swallowed by splitPos as the atlas directory (it would resolve to
      // atlas/ not initialized because the filepath gets popped as dirArg).
      // Atlas dir is only recognized via `--dir` or as the trailing positional
      // when the preceding positional is a filepath.
      const rest = [...positional]
      let dirArg = String(opts.dir ?? '.')
      if (!opts.dir) {
        const looksLikeFile = (p) => /\.[a-z0-9]+$/i.test(String(p))
        const last = rest[rest.length - 1]
        const lastIsDir = Boolean(last) && existsSync(resolve(last)) && statSync(resolve(last)).isDirectory()
        // Our convention: atlas dir follows the filepath (`atlas context <file> <dir>`).
        if (rest.length > 1 && lastIsDir && !looksLikeFile(last)) dirArg = rest.pop()
        else if (rest.length === 1 && lastIsDir && /(^|\/)atlas$/i.test(String(last))) dirArg = rest.pop()
      }
      // atlasDir() appends 'atlas' itself, so `--dir atlas` would become
      // atlas/atlas. Strip that segment first.
      const rootArg = /(^|[\\/])atlas$/i.test(dirArg) ? resolve(dirArg, '..') : dirArg
      return contextCmd(atlasDir(rootArg), { ...opts, _path: opts.path || rest[rest.length - 1] })
    }
    case 'query': {
      const { dirArg, rest } = splitPos(positional)
      opts._q = rest.join(' ') || opts.q
      return query(atlasDir(dirArg), opts)
    }
    case 'get': {
      const { dirArg, rest } = splitPos(positional)
      return get(atlasDir(dirArg), { _id: opts.id || rest[0] })
    }
    case 'update': {
      const { dirArg, rest } = splitPos(positional)
      return update(atlasDir(dirArg), { _id: opts.id || rest[0], status: opts.status, summary: opts.summary, tags: opts.tags, filter: opts.filter, dryRun: opts['dry-run'] })
    }
    case 'delete': {
      const { dirArg, rest } = splitPos(positional)
      return deleteNode(atlasDir(dirArg), { _id: opts.id || rest[0], force: opts.force, filter: opts.filter, dryRun: opts['dry-run'] })
    }
    case 'prune': {
      const { dirArg, rest } = splitPos(positional)
      return prune(atlasDir(dirArg), { days: opts.days, dryRun: opts['dry-run'], force: opts.force })
    }
    case 'edit': {
      const { dirArg, rest } = splitPos(positional)
      return edit(atlasDir(dirArg), { _id: opts.id || rest[0] })
    }
    case 'recent': return recent(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'stat': return stat(atlasDir(positional[positional.length - 1] ?? '.'))
    case 'scan': return scan(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'export': return exportGraph(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'cluster': return cluster(atlasDir(positional[positional.length - 1] ?? '.'))
    case 'rebuild': return rebuild(atlasDir(positional[positional.length - 1] ?? '.'))
    case 'migrate': return migrate(atlasDir(positional[positional.length - 1] ?? '.'))
    case 'doctor': return doctor()
    case 'check': return check(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    case 'verify': return verify(atlasDir(positional[positional.length - 1] ?? '.'), opts)
    default:
      console.error(usage())
      process.exitCode = 1
  }
}

// Run only when invoked directly; when imported (MCP server) skip auto-run.
// realpathSync: argv may be a symlink (e.g. ~/.config/opencode/skills/atlas-owner)
// while import.meta.url is always the realpath — compare resolved paths.
const invokedMain = (() => {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
  } catch { return false }
})()
if (invokedMain) {
  main().catch((e) => { console.error(e); process.exitCode = 1 })
}

// In-process runner for the MCP server: executes a command, captures output.
export async function runCmd(argv) {
  const logs = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a) => logs.push(a.join(' '))
  console.error = (...a) => logs.push(a.join(' '))
  const origCode = process.exitCode
  process.exitCode = 0
  try {
    await main(argv)
  } catch (e) {
    logs.push(String(e && e.stack || e))
    process.exitCode = 1
  }
  const code = process.exitCode
  process.exitCode = origCode
  console.log = origLog
  console.error = origErr
  return { code, output: logs.join('\n') }
}
