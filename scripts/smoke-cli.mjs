import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, '..', 'skill', 'scripts', 'atlas.mjs')
const dir = mkdtempSync(join(tmpdir(), 'atlas-smoke-c'))

function run(...args) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' })
}
function ok(cond, msg) {
  if (!cond) { console.error('FAIL:', msg); process.exitCode = 1; throw new Error(msg) }
  console.log('ok  ', msg)
}

try {
  run('init', dir)
  const manifest = JSON.parse(execFileSync(process.execPath, ['-e',
    `console.log(require('fs').readFileSync(${JSON.stringify(join(dir, 'atlas', 'manifest.json'))}, 'utf8'))`], { encoding: 'utf8' }))
  ok(manifest.schema_version === 6, 'init writes schema v6')

  run('record', '--id', 'REQ-001', '--type', 'requirement', '--status', 'active', '--tags', 'core', '--summary', 'seed requirement', dir)
  run('record', '--id', 'FEAT-001', '--type', 'feature', '--status', 'active', '--tags', 'seo', '--summary', 'peta hreflang', '--conn', 'REQ-001:satisfies', dir)
  run('record', '--id', 'BUG-001', '--type', 'bug', '--status', 'fixed', '--tags', 'seo', '--summary', 'hreflang duplikat', '--conn', 'FEAT-001:fixes', dir)

  const q = run('query', 'hreflang', dir)
  ok(q.includes('FEAT-001') && q.includes('BUG-001'), 'query finds nodes by keyword')
  ok(run('get', 'BUG-001', dir).includes('hreflang duplikat'), 'get returns full node')
  ok(run('stat', dir).includes('total=3'), 'stat counts nodes')
  ok(run('check', dir).includes('OK'), 'check passes on clean graph')

  let rejected = false
  try {
    run('record', '--id', 'TASK-001', '--type', 'task', '--status', 'done', '--tags', 'auto', '--summary', 'change: /tmp/x (+1/-1) — edit via tool', '--conn', 'REQ-001:relates', dir)
  } catch { rejected = true }
  ok(rejected, 'record rejects log-line summary')

  rmSync(dir, { recursive: true, force: true })
  console.log('smoke-cli: PASS')
} catch (e) {
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
  console.error('smoke-cli: FAIL', e.message)
  process.exit(1)
}
