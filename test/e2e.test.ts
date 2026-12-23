/** Levanta el panel real contra Docker y recorre el flujo completo. Crea y borra sólo recursos con prefijo propio. */
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-e2e-')), repo = path.join(dir, 'hello'), PREFIX = 'andene2e', EDGE = 18080, PANEL = 14000
const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a])
let srv: ChildProcess, out = '', cookie = ''
async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${PANEL}/api${p}`, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie')!.split(';')[0]
  const j = await r.json(); if (!r.ok) throw new Error(j.error); return j
}
const hit = (host: string, p = '/'): Promise<{ status: number; body: string }> => new Promise((ok, no) => http.get({ port: EDGE, host: '127.0.0.1', path: p, headers: { host }, agent: false }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => ok({ status: r.statusCode!, body: b })) }).on('error', no))
async function done(sid: string, dep: string): Promise<any> {
  for (let i = 0; i < 400; i++) { const d = (await api(`/services/${sid}/deployments`)).find((x: any) => x.id === dep); if (d?.finished) { if (d.status === 'FAILED') console.log(fs.readFileSync(path.join(dir, 'data/logs', `${dep}.build.log`), 'utf8').slice(-2500)); return d } await sleep(250) }
  throw new Error('timeout')
}
const app = (v: string) => `require('http').createServer((q,r)=>r.end(JSON.stringify({v:'${v}',msg:process.env.MSG,db:process.env.DATABASE_URL,built:require('fs').readFileSync('built.txt','utf8').trim()}))).listen(process.env.PORT)`

before(async () => {
  fs.mkdirSync(repo); execFileSync('git', ['init', '-q', '-b', 'main', repo])
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'hello', scripts: { build: 'echo $MSG > built.txt', start: 'node index.js' } }))
  fs.writeFileSync(path.join(repo, 'index.js'), app('1')); git('add', '.'); git('commit', '-qm', 'first')
  srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: { ...process.env, DATA_DIR: path.join(dir, 'data'), ANDEN_PREFIX: PREFIX, PANEL_PORT: String(PANEL), HTTP_PORT: String(EDGE), SUBNET_BASE: '231', GIT_ALLOW_PROTOCOL: 'file:https', POLL_SECONDS: '3' } })
  srv.stdout!.on('data', d => out += d); srv.stderr!.on('data', d => { out += d; if (process.env.VERBOSE) process.stderr.write(d) })
  for (let i = 0; i < 100 && !out.includes('inicial'); i++) await sleep(200)
  const code = /inicial: (\w+)/.exec(out)?.[1]; assert.ok(code, out)
  await assert.rejects(api('/projects'), /Sign in/)
  await assert.rejects(api('/setup', 'POST', { name: 'admin', password: 'una-clave-larga', code: 'nope' }), /setup code/)
  await api('/setup', 'POST', { name: 'admin', password: 'una-clave-larga', code })
})
after(async () => {
  for (const p of await api('/projects').catch(() => [])) await api(`/projects/${p.id}`, 'DELETE', { confirm: p.name }).catch(e => console.error(e))
  srv?.kill(); execFileSync('docker', ['rm', '-fv', `${PREFIX}-edge`])
  const left = execFileSync('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`]).toString() + execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=${PREFIX}-vol`]).toString()
  execFileSync('docker', ['network', 'rm', `${PREFIX}-core`]); execFileSync('docker', ['volume', 'rm', '-f', `${PREFIX}-edge-data`])
  fs.rmSync(dir, { recursive: true, force: true }); assert.equal(left, '', 'quedaron recursos sin borrar')
})

test('flujos en paralelo', { concurrency: 8 }, async t => {
  await Promise.all([
    t.test('repo + Postgres: deploy, sin corte, auto deploy, falla y rollback', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'template', id: 'postgres' } }), [pg] = p.created
      const { created: [web] } = await api(`/envs/${p.env}/services`, 'POST', { create: { type: 'repo', repo: `file://${repo}`, branch: 'main' } })
      const { domain } = await api(`/services/${web}/domain`, 'POST')
      await api(`/services/${web}`, 'PATCH', { config: { vars: { MSG: "it's $HOME", DATABASE_URL: '${{Postgres.DATABASE_URL}}' } } })
      let v = await api(`/envs/${p.env}`); assert.deepEqual(v.edges, [{ from: web, to: pg }]); assert.equal(v.changes.length, 2)
      const { deployed } = await api(`/envs/${p.env}/deploy`, 'POST'); assert.equal(deployed.length, 2)
      assert.equal((await done(pg, deployed[0])).status, 'ACTIVE'); assert.equal((await done(web, deployed[1])).status, 'ACTIVE')
      let r = JSON.parse((await hit(domain)).body)
      assert.equal(r.v, '1'); assert.equal(r.msg, "it's $HOME"); assert.equal(r.built, "it's $HOME"); assert.match(r.db, /^postgresql:\/\/postgres:\w{32}@postgres\.anden\.internal:5432\/main$/)
      assert.equal((await api(`/envs/${p.env}`)).changes.length, 0)
      // Datos
      await api(`/services/${pg}/sql`, 'POST', { query: `create table "Ho""la"(id int, t text); insert into "Ho""la" values (1, E'a,"b"\\nc'), (2, null)` })
      assert.deepEqual(await api(`/services/${pg}/tables`), [{ schema: 'public', name: 'Ho"la' }])
      assert.deepEqual((await api(`/services/${pg}/rows?schema=public&table=${encodeURIComponent('Ho"la')}`)).rows, [['1', 'a,"b"\nc'], ['2', 'NULL']])
      // Un push se despliega solo y el tráfico no se corta
      let fails = 0, stop = false, n = 0
      const load = (async () => { while (!stop) { n++; await hit(domain).then(x => { if (x.status !== 200) fails++ }, () => fails++); await sleep(20) } })()
      fs.writeFileSync(path.join(repo, 'index.js'), app('2')); git('commit', '-qam', 'second')
      let list: any[] = []
      for (let i = 0; i < 200; i++) { list = await api(`/services/${web}/deployments`); if (list.length === 2 && list[0].finished) break; await sleep(250) }
      assert.equal(list[0].status, 'ACTIVE'); assert.equal(list[0].message, 'second'); assert.equal(list[1].status, 'REMOVED')
      await sleep(500); stop = true; await load; assert.equal(fails, 0, `${fails} de ${n} pedidos fallaron`)
      assert.equal(JSON.parse((await hit(domain)).body).v, '2')
      // Un deploy roto no baja la versión que anda
      await api(`/services/${web}`, 'PATCH', { config: { start: 'exit 3' } })
      const bad = await done(web, (await api(`/envs/${p.env}/deploy`, 'POST')).deployed[0]); assert.equal(bad.status, 'FAILED'); assert.match(bad.error, /code 3/)
      assert.equal((await hit(domain)).status, 200)
      const back = await done(web, (await api(`/deployments/${list[1].id}/rollback`, 'POST', {})).deployed[0])
      assert.equal(back.status, 'ACTIVE'); assert.equal(JSON.parse((await hit(domain)).body).v, '1')
      // Los datos sobreviven a un redeploy de la base; el TCP proxy escucha
      await api(`/services/${pg}/tcp`, 'POST', { port: 5432 })
      assert.equal((await done(pg, (await api(`/services/${pg}/deploy`, 'POST')).deployed[0])).status, 'ACTIVE')
      assert.equal((await api(`/services/${pg}/tables`)).length, 1)
      const port = (await api(`/envs/${p.env}`)).services.find((s: any) => s.id === pg).config.tcp.hostPort
      const net = await import('node:net'); await new Promise<void>((ok, no) => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); ok() }); s.on('error', no) })
      // Entorno duplicado
      const e2 = await api(`/projects/${p.id}/envs`, 'POST', { name: 'staging', from: p.env }); v = await api(`/envs/${e2.id}`)
      assert.equal(v.services.length, 2); assert.notEqual(v.services[1].config.domains[0], domain)
    }),
    t.test('imagen con réplicas, reinicio y baja', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'image', image: 'nginx:alpine' } }), [s] = p.created
      const { domain } = await api(`/services/${s}/domain`, 'POST'); await api(`/services/${s}`, 'PATCH', { config: { replicas: 2, memMb: 64 } })
      const { deployed: [d] } = await api(`/envs/${p.env}/deploy`, 'POST'); assert.equal((await done(s, d)).status, 'ACTIVE')
      assert.match((await hit(domain)).body, /nginx/)
      assert.equal(execFileSync('docker', ['ps', '-q', '--filter', `label=${PREFIX}.service=${s}`]).toString().trim().split('\n').length, 2)
      await api(`/deployments/${d}/restart`, 'POST', {}); await api(`/deployments/${d}/remove`, 'POST', {}); assert.equal((await hit(domain)).status, 404)
    }),
    t.test('función', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'function', code: 'Bun.serve({port:process.env.PORT,fetch:()=>new Response("hola "+process.env.ANDEN_SERVICE_NAME)})' }, deploy: true }), [s] = p.created
      assert.equal((await done(s, p.deployed[0])).status, 'ACTIVE')
      assert.equal((await hit((await api(`/envs/${p.env}`)).services[0].config.domains[0])).body, 'hola function-bun')
    }),
    t.test('bucket', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'bucket' }, deploy: true }), [s] = p.created
      assert.equal((await done(s, p.deployed[0])).status, 'ACTIVE')
      const put = await fetch(`http://127.0.0.1:${PANEL}/api/services/${s}/files?path=${encodeURIComponent('fotos/ñandú 1.txt')}&type=text/plain`, { method: 'PUT', headers: { cookie, 'content-type': 'application/octet-stream' }, body: 'hola bucket' }); assert.equal(put.status, 200, await put.text())
      assert.deepEqual((await api(`/services/${s}/files?path=`)).map((f: any) => [f.name, f.dir]), [['fotos', true]])
      const [f] = await api(`/services/${s}/files?path=fotos`); assert.equal(f.name, 'ñandú 1.txt'); assert.equal(f.size, 11)
      const g = await fetch(`http://127.0.0.1:${PANEL}/api/services/${s}/file?path=${encodeURIComponent('fotos/ñandú 1.txt')}`, { headers: { cookie } }); assert.equal(await g.text(), 'hola bucket')
      const v = await api(`/services/${s}/resolved`), host = v.ANDEN_PUBLIC_DOMAIN
      assert.equal((await hit(host, `/${v.BUCKET}/fotos/`)).status, 403)
      const s3 = execFileSync('curl', ['-s', '--noproxy', '*', '--aws-sigv4', 'aws:amz:us-east-1:s3', '--user', `${v.AWS_ACCESS_KEY_ID}:${v.AWS_SECRET_ACCESS_KEY}`, '--resolve', `${host}:${EDGE}:127.0.0.1`, `http://${host}:${EDGE}/${v.BUCKET}?list-type=2`]).toString(); assert.match(s3, /fotos\//)
      await api(`/services/${s}/files?path=fotos`, 'DELETE'); assert.deepEqual(await api(`/services/${s}/files?path=`), [])
    }),
    t.test('redis y sitio subido', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'template', id: 'redis' }, deploy: true }); assert.equal((await done(p.created[0], p.deployed[0])).status, 'ACTIVE')
      const { created: [w] } = await api(`/envs/${p.env}/services`, 'POST', { create: { type: 'upload' } }), { token } = await api(`/services/${w}/upload-token`)
      fs.mkdirSync(path.join(dir, 'site')); fs.writeFileSync(path.join(dir, 'site/index.html'), '<h1>sitio</h1>')
      const tgz = execFileSync('tar', ['-cz', '-C', path.join(dir, 'site'), '.'])
      const up = (t: string) => fetch(`http://127.0.0.1:${PANEL}/api/upload/${w}`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream' }, body: tgz as any })
      assert.equal((await up('mal')).status, 401)
      const { deployed } = await (await up(token)).json() as any; assert.equal((await done(w, deployed)).status, 'ACTIVE')
      const d = (await api(`/envs/${p.env}`)).services.find((s: any) => s.id === w).config.domains[0]
      assert.equal((await hit(d)).body, '<h1>sitio</h1>'); assert.equal((await hit(d, '/ruta/spa')).body, '<h1>sitio</h1>')
    }),
    t.test('mysql: datos y sólo lectura', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'template', id: 'mysql' }, deploy: true }), [s] = p.created
      assert.equal((await done(s, p.deployed[0])).status, 'ACTIVE')
      await api(`/services/${s}/sql`, 'POST', { query: "create table t(id int, x text); insert into t values (1, 'a\\tb')" })
      assert.deepEqual((await api(`/services/${s}/tables`)).map((x: any) => x.name), ['t']); assert.deepEqual((await api(`/services/${s}/rows?schema=main&table=t`)).rows, [['1', 'a\tb']])
      await assert.rejects(api(`/services/${s}/sql`, 'POST', { query: 'select nope' }), /nope/)
    }),
    t.test('mongo', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'template', id: 'mongo' }, deploy: true })
      assert.equal((await done(p.created[0], p.deployed[0])).status, 'ACTIVE')
    }),
    t.test('cron, consola y logs', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'image', image: 'nginx:alpine' } }), [s] = p.created
      await api(`/services/${s}`, 'PATCH', { config: { cron: '* * * * *', start: 'echo corrio-cron' } })
      const { deployed: [d] } = await api(`/envs/${p.env}/deploy`, 'POST'); assert.equal((await done(s, d)).status, 'ACTIVE')
      const box = await api(`/envs/${p.env}/services`, 'POST', { create: { type: 'image', image: 'nginx:alpine' }, deploy: true }); await done(box.created[0], box.deployed[0])
      const { WebSocket } = await import('ws')
      const talk = (path: string, origin: string | undefined, want: RegExp, send?: string) => new Promise<boolean>(ok => { const w = new WebSocket(`ws://127.0.0.1:${PANEL}/ws${path}`, { headers: { cookie, ...(origin ? { origin } : {}) } }); let b = ''; const t = setTimeout(() => { w.terminate(); ok(false) }, 4000); w.on('message', m => { b += m; if (send) { w.send(JSON.stringify({ d: send })); send = undefined } if (want.test(b)) { clearTimeout(t); w.terminate(); ok(true) } }); w.on('error', () => { clearTimeout(t); ok(false) }) })
      const good = `http://127.0.0.1:${PANEL}`
      assert.equal(await talk(`/console/${box.created[0]}`, good, /res-42/, 'echo res-$((40+2))\n'), true)
      assert.equal(await talk(`/console/${box.created[0]}`, 'http://malo.example', /./), false); assert.equal(await talk(`/console/${box.created[0]}`, undefined, /./), false)
      let ran = false; for (let i = 0; i < 18 && !ran; i++) ran = await talk(`/logs/${d}`, good, /corrio-cron/)
      assert.ok(ran, 'el cron no corrió')
    }),
  ])
})
