import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-test-'))
const { readRepoFile } = await import('../server/repofile.ts'), { baseConfig } = await import('../server/model.ts')
const cfg = (o = {}) => baseConfig({ type: 'repo', repo: 'https://github.com/a/b', branch: '' }, o), prod = { name: 'production', pr: null }
const dir = (files: Record<string, string>) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-rf-')); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t) } return d }
const J = JSON.stringify

test('railway.json manda sobre el panel y respeta entornos', () => {
  const d = dir({ 'railway.json': J({ $schema: 'x', build: { builder: 'NIXPACKS', buildCommand: 'make', nixpacksPlan: {} }, deploy: { startCommand: 'run $PORT', preDeployCommand: ['migrate'], numReplicas: 2, healthcheckPath: 'ok', healthcheckTimeout: 1, restartPolicyType: 'NEVER', sleepApplication: true, region: 'x', cronSchedule: null, limitOverride: { containers: { cpu: 1, memoryBytes: 536870912 } } }, environments: { production: { deploy: { startCommand: 'prod', numReplicas: null } }, pr: { deploy: { startCommand: 'pr' } } } }) })
  const r = readRepoFile(d, cfg({ start: 'panel', cron: '0 1 * * *', builder: 'static' }), prod)!, c = r.config
  assert.deepEqual([c.start, c.build, c.preDeploy, c.replicas, c.healthPath, c.healthTimeout, c.restart, c.sleep, c.cpu, c.memMb, c.cron, c.builder], ['prod', 'make', 'migrate', 2, '/ok', 5, 'no', 10, 1, 512, '0 1 * * *', 'static'])
  assert.deepEqual(r.file.ignored, ['nixpacksPlan']); assert.equal(r.file.set['Comando de arranque'], 'prod')
  assert.equal(readRepoFile(d, cfg(), { name: 'pr-3', pr: { number: 3 } })!.config.start, 'pr'); assert.equal(readRepoFile(d, cfg(), { name: 'otro', pr: null })!.config.start, 'run $PORT')
})
test('toml, carpeta del servicio y Dockerfile con otro nombre', () => {
  const d = dir({ 'railway.json': J({ deploy: { startCommand: 'raiz' } }), 'api/railway.toml': '[build]\ndockerfilePath = "Dockerfile.api"\nwatchPatterns = ["api/**"]\n[deploy]\nstartCommand = "api"\n' })
  const r = readRepoFile(d, cfg({ rootDir: 'api' }), prod)!; assert.deepEqual([r.config.start, r.config.builder, r.dockerfile, r.config.watch], ['api', 'dockerfile', 'Dockerfile.api', ['api/**']])
  assert.equal(readRepoFile(d, cfg({ rootDir: 'web' }), prod)!.config.start, 'raiz'); assert.equal(readRepoFile(dir({}), cfg(), prod), null)
})
test('archivos inválidos se explican', () => {
  const bad = (t: string, m: RegExp, c = {}) => assert.throws(() => readRepoFile(dir({ 'railway.json': t }), cfg(c), prod), m)
  bad('{', /railway\.json: no se pudo leer/); bad('[]', /tiene que contener un objeto/); bad(J({ deploy: { startCommand: 5 } }), /startCommand tiene que ser texto/); bad(J({ deploy: { cronSchedule: 'x' } }), /railway\.json: Cron necesita/); bad(J({ deploy: { requiredMountPath: '/data' } }), /volumen montado en \/data/)
  bad(J({ deploy: { numReplicas: 3 } }), /pueden tener 1 réplica/, { volumes: [{ name: 'v', mount: '/d' }] })
  const d = dir({}); fs.writeFileSync(path.join(process.env.DATA_DIR!, 'fuera'), '{}'); fs.symlinkSync(path.join(process.env.DATA_DIR!, 'fuera'), path.join(d, 'railway.json')); assert.throws(() => readRepoFile(d, cfg(), prod), /fuera del repositorio/)
})
