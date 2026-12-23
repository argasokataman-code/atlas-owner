// atlas-owner plugin — enforce Atlas graph memory in any opencode project.
// On project load: scaffolds atlas/ (manifest + shards + tags_index + PROTOCOL)
// if neither atlas/ nor legacy memory/ exists, then injects PROTOCOL.md into
// project instructions so the protocol is always in context.
//
// Install: add to opencode.json "plugin" array, e.g.
//   "plugin": ["/abs/path/to/atlas-owner/plugin/index.js"]
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCmd, SCHEMA_VERSION } from '../skill/scripts/atlas.mjs'

// ponytail: duplicated with skill/scripts/atlas.mjs PROTOCOL. Keep in sync.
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
- Modular: nodes live in index.{n}.json shards (auto-split at 300 default; ATLAS_MAX_SHARD overrides). id_map.json maps id -> shard; tags_index.json maps tag -> [{id, shard}].
- Never read atlas/*.json raw. Use the CLI: query, recent, get, record, update.
- summary <= 140 chars. node files <= 200 lines.
- Quality: no \`change:\`/\`verify:\` log-line summaries, no single-anchor fanout, #auto <= 25% of active nodes.
- Anchor auto/agent nodes via \`atlas context <file>\`, never id_map[0].
- \`atlas/features/<fitur>/\` is derived: rebuilt from active nodes on every mutation; never hand-edit, run \`atlas rebuild\` if \`check\` reports \`features-fresh\`.
- Detail files live at \`atlas/nodes/<fitur>/<ID>.md\` (same feature slug as features/); flat \`atlas/nodes/<ID>.md\` is legacy and migrated by \`atlas rebuild\`.

## Types: requirement, feature, task, bug, decision, business, positive, negative, edge, pitfall
## Status: active, done, fixed, open, archived
## Connections: fixes, caused, led_to, relates, blocks, depends, contradicts, example_of, implements, satisfies

## Classification — choose one type:
- business: market/pricing/value-proposition state
- decision: a choice made (with reason)
- positive/negative: what worked / what failed
- edge: boundary case worth remembering
- pitfall: a trap to avoid (not just a failure)
- requirement/feature/task/bug: standard dev backlog
`

const README = `# Atlas — Product Owner Graph Memory

- manifest.json + index.{n}.json (shards) + id_map.json + tags_index.json + nodes/*.md
- Read via CLI (query/recent/get/record), never raw JSON.
- Record every significant requirement, feature, decision, bug, task, gotcha.
`

function todayStr() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// M6b preflight: pull the target path out of a tool call. edit/write carry it
// in filePath; bash carries it inside the command. ponytail: for bash, take the
// first token that exists on disk, else the first code-file token — skips
// version strings like `1.2.3` and non-file noise.
function extractPath(root, tool, args) {
  if (!args) return ''
  if (tool === 'edit' || tool === 'write') return args.filePath || args.path || ''
  if (tool === 'bash') {
    const cmd = args.command || args.cmd || ''
    const m = cmd.match(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+/g) || []
    if (!m.length) return ''
    const codeRe = /\.(js|jsx|ts|tsx|mjs|cjs|php|py|go|rb|java|kt|rs|c|cpp|h|json|md|vue|svelte|css|scss|html|xml|yaml|yml)$/i
    for (const c of m) {
      const p = c.startsWith('/') ? c : join(root, c)
      if (existsSync(p)) return c
    }
    return m.find((c) => codeRe.test(c)) || ''
  }
  return ''
}

// ponytail: global 10s throttle — one context call per tool burst, no timer
// cleanup, no per-path dedupe (a burst edits one file anyway).
const PREFLIGHT_MS = 10 * 1000
let lastPreflightAt = 0

function openIssueIds(text) {
  const ids = []
  for (const line of (text || '').split('\n')) {
    const m = line.match(/^\[([A-Z]+-\d+)\] [a-z]+\/(open) /)
    if (m) ids.push(m[1])
  }
  return ids
}

// Preflight: query the graph for open bugs/issues touching this path and warn.
// Best-effort — never blocks the tool, never throws.
async function preflight(root, atlas, path) {
  const now = Date.now()
  if (now - lastPreflightAt < PREFLIGHT_MS) return
  lastPreflightAt = now
  try {
    const res = await runCmd(['node', 'atlas', 'context', path, root])
    const open = openIssueIds(res.output)
    if (open.length) {
      console.log(`[atlas] ⚠ open bug ${open.join(', ')} on ${path} — see context`)
    }
  } catch { /* preflight is best-effort */ }
}

export default async ({ directory }) => {
  const root = resolve(directory || process.cwd())
  // Never scaffold into the home directory or a bare shell dir without a project marker.
  if (root === homedir()) return {}
  const atlas = join(root, 'atlas')
  const proto = join(atlas, 'PROTOCOL.md')
  const hasAtlas = existsSync(join(atlas, 'manifest.json'))
  const hasLegacy = existsSync(join(root, 'memory'))
  // <atlas> placeholder in PROTOCOL -> real path to atlas.mjs (this plugin's sibling).
  const cliPath = fileURLToPath(new URL('../skill/scripts/atlas.mjs', import.meta.url))
  const protocolText = PROTOCOL.replaceAll('<atlas>', cliPath)

  if (!hasAtlas && !hasLegacy) {
    mkdirSync(join(atlas, 'nodes'), { recursive: true })
    const today = todayStr()
    const manifest = `{
  "schema_version": ${SCHEMA_VERSION},
  "updated": "${today}",
  "active_shard": 0,
  "node_count": 0,
  "seed_id": null
}
`
    const shard = `{
  "shard": 0,
  "nodes": []
}
`
    // 'wx' = fail if file already exists (concurrent plugin load race)
    for (const [f, c] of [
      ['manifest.json', manifest],
      ['index.0.json', shard],
      ['tags_index.json', '{}\n'],
      ['id_map.json', '{}\n'],
    ]) {
      try {
        writeFileSync(join(atlas, f), c, { flag: 'wx' })
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
    }
    writeFileSync(proto, protocolText)
    writeFileSync(join(atlas, 'rules.md'), RULES)
    writeFileSync(join(atlas, 'README.md'), README)
    console.log('[atlas-owner] scaffolded atlas/ graph memory (modular shards)')
  } else if (hasAtlas && !existsSync(proto)) {
    // Repair: atlas/ exists but protocol was lost. Only inject paths that exist.
    writeFileSync(proto, protocolText)
  }

  return {
    config: (cfg) => {
      if (hasLegacy || !existsSync(proto)) return
      const instructions = cfg.instructions ?? []
      if (!instructions.includes('atlas/PROTOCOL.md')) {
        instructions.push('atlas/PROTOCOL.md')
        cfg.instructions = instructions
      }
    },
    // M6b preflight: warn about open bugs/issues on the file being touched
    // before the tool runs. Best-effort, 10s throttle, skip when no atlas/.
    'tool.execute.before': async (input, output) => {
      if (hasLegacy || !existsSync(join(atlas, 'manifest.json'))) return
      if (input.tool !== 'edit' && input.tool !== 'write' && input.tool !== 'bash') return
      const path = extractPath(root, input.tool, output?.args || {})
      if (!path) return
      await preflight(root, atlas, path)
    },
    // Auto-record REMOVED (schema v6). Every edit/bash used to write a
    // `change: <path> (+) — edit via tool` or `verify:` node anchored to
    // id_map[0], producing 85-87% noise and a single-anchor star graph.
    // Quality memory is written deliberately by the agent (PROTOCOL §Record);
    // if auto-record is ever needed again, anchor via `atlas context <file>`
    // and never tag-only `auto` without a detail file.
    'tool.execute.after': async () => {},
  }
}
