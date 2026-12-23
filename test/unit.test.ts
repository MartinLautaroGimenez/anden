import test from 'node:test'
import assert from 'node:assert/strict'
import { Resolver, applyPatch, baseConfig, cronMatches, deployOrder, needsBuild, parseRepo, references, renameRefs } from '../server/model.ts'
import { watchMatches } from '../server/build.ts'
import type { Service } from '../server/types.ts'

const svc = (id: string, name: string, vars: Record<string, string>): Service => ({ id, name, env_id: 'e', grp: null, kind: 'image', icon: '', x: 0, y: 0, token: '', created: 0, deployed: null, config: baseConfig({ type: 'image', image: 'x' }, { vars }) })
const env = { n: 1, id: 'e', project_id: 'p', name: 'production', shared: { REGION: 'ar' }, pr: null }

test('resuelve referencias entre servicios, compartidas y anidadas', () => {
  const db = svc('1', 'My DB', { PASS: 'a$b', URL: 'pg://u:${{PASS}}@${{ANDEN_PRIVATE_DOMAIN}}' }), app = svc('2', 'app', { DATABASE_URL: '${{My DB.URL}}', R: '${{ shared.REGION }}' })
  const v = new Resolver([db, app], env, 'p').vars(app)
  assert.equal(v.DATABASE_URL, 'pg://u:a$b@my-db.anden.internal'); assert.equal(v.R, 'ar')
  assert.deepEqual(references(app, [db, app]), ['1'])
  assert.equal(renameRefs('${{My DB.URL}} ${{X}}', 'My DB', 'pg'), '${{pg.URL}} ${{X}}')
})
test('da las variables de Railway que las apps usan para encontrar el volumen', () => {
  const a = svc('1', 'app', { RAILWAY_SERVICE_NAME: 'propio' }); a.config.volumes = [{ name: 'datos', mount: '/data' }]; a.config.domains = ['a.example.com']
  const v = new Resolver([a], env, 'p').vars(a)
  assert.deepEqual([v.RAILWAY_VOLUME_MOUNT_PATH, v.ANDEN_VOLUME_MOUNT_PATH, v.RAILWAY_ENVIRONMENT_NAME, v.RAILWAY_ENVIRONMENT_ID, v.RAILWAY_PUBLIC_DOMAIN, v.RAILWAY_SERVICE_NAME], ['/data', '/data', 'production', 'e', 'a.example.com', 'propio'])
  assert.equal(new Resolver([svc('2', 'b', {})], env, 'p').vars(svc('2', 'b', {})).RAILWAY_VOLUME_MOUNT_PATH, undefined)
})
test('detecta ciclos y referencias rotas', () => {
  const a = svc('1', 'a', { X: '${{b.X}}' }), b = svc('2', 'b', { X: '${{a.X}}' })
  assert.throws(() => new Resolver([a, b], env, 'p').vars(a), /circular/)
  assert.throws(() => new Resolver([a], env, 'p').vars(a), /no existe/)
})
test('orden de deploy', () => {
  const g: any = { app: ['db', 'cache'], db: [], cache: ['db'] }
  assert.deepEqual(deployOrder(['app', 'cache', 'db'], i => g[i]), ['db', 'cache', 'app'])
})
test('valida la configuración', () => {
  const c = baseConfig({ type: 'image', image: 'nginx' })
  assert.deepEqual(applyPatch(c, { domains: ['App.Example.com'] }).domains, ['app.example.com'])
  for (const p of [{ domains: ['a.com {\n respond "x"'] }, { rootDir: '../../etc' }, { volumes: [{ name: 'x', mount: '/a/../b' }] }, { source: { type: 'image', image: '--privileged' } }, { source: { type: 'repo', repo: 'ext::sh -c id' } }, { source: { type: 'repo', repo: 'a/b', branch: '--upload-pack=x' } }, { vars: { 'A B': '1' } }, { cron: '99 * * * *' }, { nope: 1 }, { volumes: [{ name: 'x', mount: '/d' }], replicas: 2 }])
    assert.throws(() => applyPatch(c, p as any), JSON.stringify(p))
  assert.equal(parseRepo('user/repo'), 'https://github.com/user/repo'); assert.equal(parseRepo('https://github.com/user/repo.git'), 'https://github.com/user/repo')
  assert.equal(needsBuild(c, { ...c, replicas: 3 }), false); assert.equal(needsBuild(c, { ...c, vars: { A: '1' } }), true)
})
test('cron en UTC', () => {
  const d = new Date('2026-03-02T10:15:00Z') // lunes
  assert.ok(cronMatches('*/15 * * * *', d)); assert.ok(cronMatches('15 10 * * 1-5', d)); assert.ok(!cronMatches('15 10 * * 0', d)); assert.ok(cronMatches('15 10 5 * 1', d))
})
test('watch paths', () => {
  assert.ok(watchMatches(['/src/**'], ['src/a/b.ts'])); assert.ok(!watchMatches(['/src/**'], ['docs/x.md'])); assert.ok(!watchMatches(['/src/**', '!/src/**/*.md'], ['src/a.md']))
})
test('TOTP: vectores del RFC 6238', async () => {
  const { code, verify } = await import('../server/totp.ts'), k = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  assert.equal(code(k, 1), '287082'); assert.equal(code(k, Math.floor(1111111109 / 30)), '081804'); assert.equal(verify(k, '287082', 0, 59_000), 1); assert.equal(verify(k, '287082', 1, 59_000), null)
})
