import { mkdtempSync, rmSync, readdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
const CLI = fileURLToPath(new URL('../skill/scripts/atlas.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'atlas-smoke-f'))
const run = (...a) => execFileSync(process.execPath, [CLI, ...a], { encoding: 'utf8' })
const check = (...a) => { try { return { ok: true, out: run(...a) } } catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') } } }
let failed = 0
const ok = (c, m) => { if (!c) { console.error('FAIL', m); failed++ } else console.log('ok  ', m) }
try {
  run('init', dir)
  run('record', '--id', 'REQ-001', '--type', 'requirement', '--status', 'active', '--tags', 'core', '--summary', 'seed req', dir)
  run('record', '--id', 'TASK-002', '--type', 'task', '--status', 'done', '--tags', 'auto', '--summary', 'auto noise', '--conn', 'REQ-001:relates', dir)
  run('record', '--id', 'BUG-003', '--type', 'bug', '--status', 'open', '--tags', 'kupon', '--summary', 'kupon bug', '--conn', 'TASK-002:relates', dir)
  const feats = () => readdirSync(join(dir, 'atlas', 'features')).sort()
  ok(JSON.stringify(feats()) === JSON.stringify(['_uncategorized', 'core', 'kupon']), 'record creates feature folders for every active node')
  run('update', 'TASK-002', '--status', 'archived', dir)
  ok(!feats().includes('_uncategorized'), 'archiving a node removes its feature folder')
  const c = check('check', dir)
  ok(c.ok, 'check passes after update sync')
  writeFileSync(join(dir, 'atlas', 'features', 'kupon', 'index.md'), '# kupon\n- BUG-999 (bug/archived): ghost\n')
  const bad = check('check', dir)
  ok(!bad.ok && /features-fresh/.test(bad.out), 'check fails features-fresh on stale feature file')
  run('rebuild', dir)
  ok(check('check', dir).ok, 'rebuild repairs features-fresh')
  run('delete', 'BUG-003', dir)
  ok(!feats().includes('kupon'), 'delete removes empty feature folder')
  ok(check('check', dir).ok, 'check passes after delete sync')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
if (failed) { console.error(`smoke-features: FAIL (${failed})`); process.exit(1) }
console.log('smoke-features: PASS')
