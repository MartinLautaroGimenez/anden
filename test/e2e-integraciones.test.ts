import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
process.env.E2E_N = '2'
const { api, app, backup, dir, repo, PREFIX, EDGE, PANEL, TG, alerts, fakes, done, getCookie, git, hit, inside, restore } = await import('./harness.ts')

test('integraciones', { concurrency: 4 }, async t => {
  await Promise.all([
    t.test('GitHub App y entornos por pull request', async () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
      let pulls: any[] = []; const comments: string[] = [], signed = (h?: string) => { const [a, b, c] = h!.slice(7).split('.'); return crypto.createVerify('RSA-SHA256').update(`${a}.${b}`).verify(publicKey, c, 'base64url') && JSON.parse(Buffer.from(b, 'base64url').toString()).iss === '77' }
      fakes['/gh/'] = q => {
        const u = q.url.slice(3), inst = q.headers.authorization === 'Bearer ghs_instalacion'
        if (u === '/app-manifests/abc123/conversions') return { id: 77, slug: 'anden-x', pem: privateKey, webhook_secret: 'secreto-hook', html_url: 'https://github.com/apps/anden-x' }
        if (u === '/repos/test/hello/installation') return signed(q.headers.authorization) ? { id: 5 } : undefined
        if (u.startsWith('/app/installations?')) return [{ id: 5 }]
        if (u === '/app/installations/5/access_tokens') return signed(q.headers.authorization) ? { token: 'ghs_instalacion', expires_at: new Date(Date.now() + 3600_000) } : undefined
        if (!inst) return undefined
        if (u.startsWith('/installation/repositories')) return { repositories: [{ full_name: 'test/hello', default_branch: 'main', private: true, pushed_at: '2026' }] }
        if (u.startsWith('/repos/test/hello/pulls')) return pulls
        if (u === '/repos/test/hello/issues/7/comments') { comments.push(q.body.body); return {} }
      }
      const m = await api('/github/app/manifest'), get = (p: string) => fetch(`http://127.0.0.1:${PANEL}/api${p}`, { headers: { cookie: getCookie() }, redirect: 'manual' })
      assert.equal(m.manifest.hook_attributes, undefined, 'sin HTTPS no se declara webhook'); assert.equal((await get('/github/app/callback?code=abc123&state=falso')).status, 400)
      const cb = await get(`/github/app/callback?code=abc123&state=${new URL(m.url).searchParams.get('state')}`); assert.equal(cb.headers.get('location'), 'https://github.com/apps/anden-x/installations/new')
      assert.deepEqual(await api('/github/repos'), [{ name: 'test/hello', branch: 'main', private: true }])

      const p = await api('/projects', 'POST', { create: { type: 'template', id: 'postgres' } }), { created: [web] } = await api(`/envs/${p.env}/services`, 'POST', { create: { type: 'repo', repo: 'test/hello', branch: 'main' } })
      await api(`/services/${web}/domain`, 'POST'); await api(`/services/${web}`, 'PATCH', { config: { vars: { MSG: 'base', DATABASE_URL: '${{Postgres.DATABASE_URL}}' } } })
      const { deployed } = await api(`/envs/${p.env}/deploy`, 'POST'); assert.equal((await done(web, deployed[1])).status, 'ACTIVE')
      git('checkout', '-qb', 'mejora'); fs.writeFileSync(path.join(repo, 'index.js'), app('pr')); git('commit', '-qam', 'cambio del pr'); git('checkout', '-q', 'main')
      pulls = [{ number: 7, head: { ref: 'mejora', repo: { full_name: 'test/hello' } } }, { number: 8, head: { ref: 'main', repo: { full_name: 'ajeno/hello' } } }]
      await api(`/projects/${p.id}`, 'PATCH', { previews: true })
      const envs = async () => (await api('/projects')).find((x: any) => x.id === p.id).envs.filter((e: any) => e.pr)
      const until = async (f: () => Promise<boolean>, what: string) => { for (let i = 0; i < 320; i++) { if (await f().catch(() => false)) return; await sleep(250) } assert.fail(what) }
      await until(async () => (await envs()).length > 0, 'no se creó el entorno'); const [e] = await envs(); assert.equal(e.name, 'pr-7')
      const v = await api(`/envs/${e.id}`), w = v.services.find((s: any) => s.kind === 'repo'), host = w.config.domains[0]; assert.match(host, /-pr-7\.localhost$/)
      await until(async () => JSON.parse((await hit(host)).body).v === 'pr', 'el preview no responde'); assert.match(JSON.parse((await hit(host)).body).db, /postgres\.anden\.internal/)
      assert.equal(comments.length, 1); assert.ok(comments[0].includes(host)); assert.equal((await envs()).length, 1, 'creó un preview para un fork')
      const raw = JSON.stringify({ action: 'closed', repository: { full_name: 'test/hello' } }), hook = (k: string) => fetch(`http://127.0.0.1:${PANEL}/webhooks/github`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', k).update(raw).digest('hex')}` }, body: raw })
      pulls = []; assert.equal((await hook('otro')).status, 401); assert.equal((await hook('secreto-hook')).status, 200)
      await until(async () => (await envs()).length === 0, 'no se borró el entorno'); await until(async () => (await hit(host)).status === 404, 'la URL sigue viva')
      await api('/github', 'PUT', { token: '' })
    }),
    t.test('railway.json: arranque, réplicas, Dockerfile propio y rollback', async () => {
      const r2 = path.join(dir, 'conarchivo'), g = (...a: string[]) => execFileSync('git', ['-C', r2, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]), put = (o: object) => { fs.writeFileSync(path.join(r2, 'railway.json'), JSON.stringify(o)); g('add', '.'); g('commit', '-qm', 'x') }
      fs.mkdirSync(r2); execFileSync('git', ['init', '-q', '-b', 'main', r2]); fs.writeFileSync(path.join(r2, 's.js'), "require('http').createServer((q,r)=>r.end(process.argv[2])).listen(process.env.PORT)"); fs.writeFileSync(path.join(r2, 'package.json'), '{}')
      put({ deploy: { startCommand: 'node s.js uno', numReplicas: 2, healthcheckPath: '/' } })
      const p = await api('/projects', 'POST', { create: { type: 'repo', repo: `file://${r2}`, branch: 'main' } }), [s] = p.created; await api(`/services/${s}/domain`, 'POST', {})
      const go = async () => done(s, (await api(`/services/${s}/deploy`, 'POST')).deployed[0]), view = async () => (await api(`/envs/${p.env}`)).services[0]
      const a = await go(); assert.equal(a.status, 'ACTIVE', a.error); let v = await view(); const host = v.config.domains[0]
      assert.equal((await hit(host)).body, 'uno'); assert.equal(a.replicas, 2); assert.equal(v.config.start, ''); assert.equal(v.repoFile.set['Comando de arranque'], 'node s.js uno'); assert.equal((await api(`/envs/${p.env}`)).changes.length, 0)
      // Un cambio de variables reutiliza la imagen y no puede perder lo que decía el archivo.
      await api(`/services/${s}`, 'PATCH', { config: { vars: { X: '1' } } }); const x = await go(); assert.equal(x.status, 'ACTIVE', x.error); assert.equal(x.replicas, 2); assert.equal((await hit(host)).body, 'uno'); assert.equal((await api(`/envs/${p.env}`)).changes.length, 0)
      fs.writeFileSync(path.join(r2, 'Otro.docker'), 'FROM node:24-bookworm-slim\nCOPY s.js /s.js\nCMD ["node","/s.js","dos"]\n'); put({ build: { dockerfilePath: 'Otro.docker' } })
      const b = await go(); assert.equal(b.status, 'ACTIVE', b.error); assert.equal((await hit(host)).body, 'dos'); assert.equal(b.replicas, 1)
      put({ deploy: { cronSchedule: 'mal' } }); const c = await go(); assert.equal(c.status, 'FAILED'); assert.match(c.error, /railway\.json: Cron/); assert.equal((await hit(host)).body, 'dos')
      const { deployed } = await api(`/deployments/${a.id}/rollback`, 'POST'); assert.equal((await done(s, deployed[0])).status, 'ACTIVE'); assert.equal((await hit(host)).body, 'uno'); v = await view(); assert.equal(v.config.start, ''); assert.equal(v.repoFile.set['Comando de arranque'], 'node s.js uno')
    }),
    t.test('importar desde Railway con datos', async () => {
      // Origen: un Postgres de verdad publicado por TCP, como el proxy público de Railway.
      const src = await api('/projects', 'POST', { create: { type: 'template', id: 'postgres' } }), [pg] = src.created
      await api(`/services/${pg}/tcp`, 'POST', { port: 5432 }); assert.equal((await done(pg, (await api(`/envs/${src.env}/deploy`, 'POST')).deployed[0])).status, 'ACTIVE')
      await api(`/services/${pg}/sql`, 'POST', { query: "create table loros(id serial primary key, n text); insert into loros(n) values ('verde'),('azul')" })
      const c = (await api(`/envs/${src.env}`)).services[0].config, gw = execFileSync('docker', ['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Gateway}}', `${PREFIX}-core`]).toString().trim(), url = `postgresql://postgres:${c.vars.POSTGRES_PASSWORD}@${gw}:${c.tcp.hostPort}/main`
      const conn = (l: any[]) => ({ edges: l.map(node => ({ node })), pageInfo: { hasNextPage: false } }), inst = (serviceId: string, serviceName: string, source: any, o = {}) => ({ serviceId, serviceName, source, domains: { serviceDomains: [], customDomains: [] }, buildCommand: null, startCommand: null, preDeployCommand: null, cronSchedule: null, healthcheckPath: null, healthcheckTimeout: null, restartPolicyType: 'ON_FAILURE', rootDirectory: null, dockerfilePath: null, watchPatterns: [], sleepApplication: false, ...o })
      fakes['/railway'] = q => {
        assert.equal(q.headers.authorization, 'Bearer token-de-railway-1234'); assert.ok(!/mutation/.test(q.body.query)); const { s, u } = q.body.variables
        if (/apiToken/.test(q.body.query)) return { errors: [{ message: 'Not Authorized' }] }
        if (/projects\(/.test(q.body.query)) return { data: { projects: conn([{ id: 'p1', name: 'loro', environments: conn([{ id: 'e1', name: 'production', isEphemeral: false }]) }]) } }
        if (/unrendered/.test(q.body.query)) return { data: { variables: !s ? { REGION: 'ar' } : s === 'pg' ? { DATABASE_URL: 'x', ...(u ? {} : { DATABASE_PUBLIC_URL: url }) } : { DB: '${{Postgres Main.DATABASE_PUBLIC_URL}}', R: '${{shared.REGION}}', SELF: 'https://${{RAILWAY_PUBLIC_DOMAIN}}', API: 'http://loro-api.railway.internal:3000', ROTA: '${{Nada.X}}', RAILWAY_PROJECT_ID: 'z' } } }
        return { data: { project: { name: 'loro', buckets: conn([]) }, environment: { name: 'production', deploymentTriggers: conn([{ serviceId: 'api', branch: 'dev' }]), volumeInstances: conn([{ serviceId: 'api', mountPath: '/data', volume: { name: 'archivos' } }]), serviceInstances: conn([inst('pg', 'Postgres Main', { image: 'ghcr.io/railwayapp-templates/postgres-ssl:16', repo: null }), inst('api', 'loro.api', { image: null, repo: 'test/loro' }, { startCommand: 'npm start', preDeployCommand: ['npm run migrate'], cronSchedule: null, healthcheckPath: '/ok', domains: { serviceDomains: [{ domain: 'x.up.railway.app', targetPort: 8080 }], customDomains: [{ domain: 'loro.com', targetPort: 8080 }] } })]) } } }
      }
      const token = 'token-de-railway-1234', [pr] = await api('/railway/projects', 'POST', { token }); assert.equal(pr.name, 'loro')
      const { id } = await api('/railway/import', 'POST', { token, project: 'p1', env: 'e1', data: true }); let j: any
      for (let i = 0; i < 240; i++) { j = await api(`/railway/jobs/${id}`); if (j.done) break; await sleep(250) }
      assert.equal(j.error, null); assert.ok(j.log.includes('Postgres Main: datos copiados'), JSON.stringify(j))
      const v = await api(`/envs/${j.env}`), a = v.services.find((s: any) => s.name === 'loro-api'), d = v.services.find((s: any) => s.name === 'Postgres Main'); assert.deepEqual(v.env.shared, { REGION: 'ar' })
      assert.deepEqual(a.config.vars, { DB: '${{Postgres Main.DATABASE_URL}}', R: '${{shared.REGION}}', SELF: 'https://${{ANDEN_PUBLIC_DOMAIN}}', API: 'http://loro-api.anden.internal:3000', ROTA: '${{Nada.X}}' })
      assert.deepEqual([a.config.source, a.config.port, a.config.preDeploy, a.config.start, a.config.healthPath, a.config.volumes, a.status], [{ type: 'repo', repo: 'https://github.com/test/loro', branch: 'dev' }, 8080, 'npm run migrate', 'npm start', '/ok', [{ name: 'archivos', mount: '/data' }], 'NEW'])
      assert.ok(j.warnings.some((x: string) => /ROTA/.test(x)) && j.warnings.some((x: string) => /loro\.com/.test(x))); assert.ok(!JSON.stringify(j).includes(c.vars.POSTGRES_PASSWORD))
      assert.deepEqual((await api(`/services/${d.id}/rows?schema=public&table=loros`)).rows, [['1', 'verde'], ['2', 'azul']])
    }),
    ...(['postgres', 'mysql'] as const).map(id => t.test(`editar filas: ${id}`, async () => {
      const p = await api('/projects', 'POST', { create: { type: 'template', id }, deploy: true }), [s] = p.created, my = id === 'mysql', schema = my ? 'main' : 'public'; assert.equal((await done(s, p.deployed[0])).status, 'ACTIVE')
      const sql = (query: string) => api(`/services/${s}/sql`, 'POST', { query }), rows = async (t = 'ed') => api(`/services/${s}/rows?schema=${schema}&table=${t}`), act = (x: object, table = 'ed') => api(`/services/${s}/rows`, 'POST', { schema, table, ...x })
      await sql(`create table ed(a int, b varchar(40), t text, primary key(a,b))`); await sql('create table libre(a int)'); await sql('insert into libre values (1)')
      const feo = `O'Brien \\' "x"; drop table ed; -- ñ\n\tfin\\`
      await act({ action: 'insert', values: { a: '1', b: 'x', t: feo } }); await act({ action: 'insert', values: { a: '1', b: 'y' } })
      let r = await rows(); assert.deepEqual(r.keys, ['a', 'b']); assert.deepEqual(r.rows, [['1', 'x', feo], ['1', 'y', null]])
      await act({ action: 'update', key: { a: '1', b: 'y' }, values: { t: '' } }); await act({ action: 'update', key: { a: '1', b: 'x' }, values: { t: null } }); assert.deepEqual((await rows()).rows, [['1', 'x', null], ['1', 'y', '']])
      await assert.rejects(act({ action: 'update', key: { a: '9', b: 'x' }, values: { t: 'z' } }), /ya no existe/); await assert.rejects(act({ action: 'update', key: { a: '1' }, values: { t: 'z' } }), /clave/i); await assert.rejects(act({ action: 'delete', key: { a: '1' } }, 'libre'), /clave primaria/)
      await act({ action: 'delete', key: { a: '1', b: 'x' } }); assert.deepEqual((await rows()).rows, [['1', 'y', '']])
    })),
  ])
})
