import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import fstatic from '@fastify/static'
import websocket from '@fastify/websocket'
import type { WebSocket } from 'ws'
import * as cfg from './config.ts'
import * as db from './db.ts'
import * as engine from './engine.ts'
import { docker, exec, logs } from './docker.ts'
import * as github from './github.ts'
import * as previews from './previews.ts'
import * as railway from './railway.ts'
import * as data from './data.ts'
import * as pg from './pg.ts'
import * as files from './files.ts'
import { running } from './data.ts'
import * as system from './system.ts'
import * as agent from './agent.ts'
import * as cloudflare from './cloudflare.ts'
import * as mcp from './mcp.ts'
import * as sleeper from './sleep.ts'
import * as tools from './tools.ts'
import * as totp from './totp.ts'
import { uploadFile } from './build.ts'
import { checkName, copyEnv, createFrom, duplicate, freeTcpPort, takenDomains, templateViews } from './create.ts'
import { Resolver, applyPatch, bad, diff, generatedDomain, isVarName, providedVars, randomName, references, renameRefs, slug } from './model.ts'
import type { EnvView, Service, ServiceView } from './types.ts'

const scrypt = promisify(crypto.scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>
const app = Fastify({ bodyLimit: 2e6, trustProxy: 'loopback, uniquelocal', logger: { level: 'warn' } })
await app.register(websocket, { options: { maxPayload: 1e6 } })
app.addContentTypeParser(['application/octet-stream', 'application/x-www-form-urlencoded', 'application/gzip'], (_r, p, done) => done(null, p))
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (r, b, done) => {
  ;(r as any).raw_ = b
  try { done(null, b.length ? JSON.parse(String(b)) : {}) } catch { done(Object.assign(new Error('JSON inválido'), { statusCode: 400 })) }
})
app.setErrorHandler((e: any, _r, rep) => {
  const code = e.statusCode >= 400 && e.statusCode < 500 && !e.json ? e.statusCode : 500
  if (code === 500) console.error(e)
  rep.code(code).send({ error: code === 500 ? `Error inesperado: ${e.message}` : e.message })
})

/* ---------- Sesión ---------- */
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const same = (a: string, b: string) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y) }
const setupCode = crypto.randomBytes(4).toString('hex')
const hasUser = () => !!db.get('SELECT 1 FROM users')
const cookie = (r: FastifyRequest) => /(?:^|;\s*)anden=([a-f0-9]{64})/.exec(r.headers.cookie ?? '')?.[1]
const userOf = (r: FastifyRequest) => { const t = cookie(r); return t ? db.get('SELECT u.id, u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?', sha(t), Date.now()) : null }
async function hash(pw: string, salt = crypto.randomBytes(16)) { return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}` }
const sameOrigin = (r: FastifyRequest) => { try { return !r.headers.origin || new URL(r.headers.origin).host === r.headers.host } catch { return false } }
const PUBLIC = new Set(['/api/session', '/api/login', '/api/setup'])

app.addHook('onRequest', async (r, rep) => {
  rep.headers({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' })
  const p = r.routeOptions.url ?? ''
  if (!p.startsWith('/api') && !p.startsWith('/ws')) return
  if (p === '/api/upload/:id') return
  // Las herramientas del agente y de MCP llaman a esta misma API desde adentro del proceso.
  if (typeof r.headers['x-anden-internal'] === 'string' && same(r.headers['x-anden-internal'], tools.INTERNAL)) return
  if (!sameOrigin(r) || (p.startsWith('/ws') && !r.headers.origin)) return rep.code(403).send({ error: 'Origen inválido' })
  if (!PUBLIC.has(p) && !userOf(r)) return rep.code(401).send({ error: 'Iniciá sesión para continuar' })
})
const fails = new Map<string, { n: number; until: number }>()
function throttle(ip: string) { const f = fails.get(ip); if (f && f.n >= 8 && f.until > Date.now()) throw Object.assign(new Error('Demasiados intentos. Esperá unos minutos.'), { statusCode: 429 }) }
function failed(ip: string) { const f = fails.get(ip); fails.set(ip, { n: f && f.until > Date.now() ? f.n + 1 : 1, until: Date.now() + 5 * 60_000 }) }
function login(r: FastifyRequest, rep: FastifyReply, uid: number) {
  const t = crypto.randomBytes(32).toString('hex')
  db.run('INSERT INTO sessions VALUES(?,?,?)', sha(t), uid, Date.now() + 30 * 864e5)
  rep.header('Set-Cookie', `anden=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${r.protocol === 'https' ? '; Secure' : ''}`)
  return { ok: true }
}
app.get('/api/session', async r => ({ user: userOf(r)?.name ?? null, setup: !hasUser() }))
app.post('/api/setup', async (r, rep) => {
  const { name, password, code } = r.body as any
  if (hasUser()) bad('La cuenta ya existe')
  throttle(r.ip)
  if (typeof code !== 'string' || !same(code.trim(), setupCode)) { failed(r.ip); bad('Código de configuración incorrecto. Aparece en el log del servidor.') }
  if (typeof name !== 'string' || !/^[\w.@-]{2,60}$/.test(name)) bad('Usuario inválido')
  if (typeof password !== 'string' || password.length < 10 || password.length > 200) bad('Usá una contraseña de al menos 10 caracteres')
  const h = await hash(password)
  if (hasUser()) bad('La cuenta ya existe')
  return login(r, rep, Number(db.run('INSERT INTO users(name,hash) VALUES(?,?)', name, h).lastInsertRowid))
})
app.post('/api/login', async (r, rep) => {
  throttle(r.ip)
  const { name, password } = r.body as any
  const u = typeof name === 'string' ? db.get('SELECT * FROM users WHERE name=?', name) : null
  const ref = u?.hash ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`
  if (!same(await hash(String(password ?? '').slice(0, 200), Buffer.from(ref.split(':')[0], 'hex')), ref) || !u) { failed(r.ip); throw Object.assign(new Error('Usuario o contraseña incorrectos'), { statusCode: 401 }) }
  if (u.totp) {
    const c = String((r.body as any).code ?? '').trim()
    if (!c) return rep.code(401).send({ error: 'Escribí el código de tu app de autenticación', needCode: true })
    if (!useCode(u, c)) { failed(r.ip); return rep.code(401).send({ error: 'Código incorrecto', needCode: true }) }
  }
  fails.delete(r.ip)
  return login(r, rep, u.id)
})
/** Acepta un código de la app (una sola vez) o uno de recuperación (que se consume). */
function useCode(u: any, c: string): boolean {
  const step = totp.verify(db.decrypt(u.totp), c, u.totp_step)
  if (step) return db.run('UPDATE users SET totp_step=? WHERE id=? AND totp_step<?', step, u.id, step).changes === 1
  const codes: string[] = JSON.parse(u.codes ?? '[]'), h = sha(c.toLowerCase().replace(/[^a-f0-9]/g, ''))
  if (!codes.includes(h)) return false
  db.run('UPDATE users SET codes=? WHERE id=?', JSON.stringify(codes.filter(x => x !== h)), u.id); return true
}
async function reauth(r: FastifyRequest) {
  throttle(r.ip)
  const u = db.get('SELECT * FROM users WHERE id=?', userOf(r)!.id), pw = String((r.body as any).password ?? '').slice(0, 200)
  if (!same(await hash(pw, Buffer.from(u.hash.split(':')[0], 'hex')), u.hash)) { failed(r.ip); bad('Contraseña incorrecta') }
  return u
}
const pending = new Map<number, string>()
app.get('/api/2fa', async r => { const u = db.get('SELECT totp, codes FROM users WHERE id=?', userOf(r)!.id); return { enabled: !!u.totp, codes: JSON.parse(u.codes ?? '[]').length } })
app.post('/api/2fa/start', async r => { const u = await reauth(r); if (u.totp) bad('La verificación en dos pasos ya está activada'); const s = totp.newSecret(); pending.set(u.id, s); return { secret: s, uri: `otpauth://totp/${encodeURIComponent(`Andén:${u.name}`)}?secret=${s}&issuer=${encodeURIComponent('Andén')}` } })
app.post('/api/2fa/enable', async r => {
  const id = userOf(r)!.id, s = pending.get(id) ?? bad('Empezá de nuevo'), step = totp.verify(s, String((r.body as any).code ?? '')) ?? bad('Código incorrecto. Revisá la hora del teléfono.')
  const codes = Array.from({ length: 8 }, () => crypto.randomBytes(5).toString('hex'))
  db.run('UPDATE users SET totp=?, totp_step=?, codes=? WHERE id=?', db.encrypt(s), step, JSON.stringify(codes.map(sha)), id)
  db.run('DELETE FROM sessions WHERE user_id=? AND token<>?', id, sha(cookie(r)!)); pending.delete(id); return { codes }
})
app.post('/api/2fa/disable', async r => { const u = await reauth(r); if (u.totp && !useCode(u, String((r.body as any).code ?? ''))) { failed(r.ip); bad('Código incorrecto') } db.run('UPDATE users SET totp=NULL, codes=NULL WHERE id=?', u.id); return { ok: true } })
app.put('/api/password', async r => {
  const u = await reauth(r), n = (r.body as any).next
  if (typeof n !== 'string' || n.length < 10 || n.length > 200) bad('Usá una contraseña de al menos 10 caracteres')
  db.run('UPDATE users SET hash=? WHERE id=?', await hash(n), u.id); db.run('DELETE FROM sessions WHERE user_id=? AND token<>?', u.id, sha(cookie(r)!)); return { ok: true }
})
system.routes(app)
app.post('/api/logout', async (r, rep) => { db.run('DELETE FROM sessions WHERE token=?', sha(cookie(r)!)); rep.header('Set-Cookie', 'anden=; Path=/; Max-Age=0'); return { ok: true } })

/* ---------- Proyectos y entornos ---------- */
const missing = (w: string): never => { throw Object.assign(new Error(`${w} no existe`), { statusCode: 404 }) }
const params = (r: FastifyRequest) => r.params as Record<string, string>
const svc = (r: FastifyRequest): Service => db.service(params(r).id) ?? missing('El servicio')
const env = (r: FastifyRequest) => db.env(params(r).id) ?? missing('El entorno')
const title = (n: unknown): string => typeof n === 'string' && n.trim() && n.length <= 60 ? n.trim() : bad('Nombre inválido')

function view(s: Service, projectName: string, envName: string): ServiceView {
  const { deployed, token, ...rest } = s, latest = db.deployments(s.id, 1)[0], live = db.liveDeployment(s.id)
  const busy = latest && ['QUEUED', 'BUILDING', 'DEPLOYING', 'FAILED'].includes(latest.status)
  return { ...rest, isNew: !deployed, slug: slug(s.name), live: !!live, status: busy ? latest.status : live?.status ?? latest?.status ?? 'NEW', provided: providedVars(s, projectName, envName), latest: latest ? { id: latest.id, status: latest.status, error: latest.error } : null, repoFile: ['repo', 'upload'].includes(s.config.source.type) ? db.repoFile(s.id) : null }
}
app.get('/api/projects', async () => db.projects().map(p => ({ ...p, envs: db.envs(p.id).map(e => ({ id: e.id, name: e.name, pr: e.pr })), services: db.envs(p.id).slice(0, 1).flatMap(e => db.services(e.id).map(s => ({ name: s.name, icon: s.icon, status: view(s, '', '').status }))) })))
app.post('/api/projects', async r => {
  const id = db.newId(), b = r.body as any
  db.insertProject(id, b.name ? title(b.name) : randomName())
  const envId = db.insertEnv(id, 'production')
  let created: string[]
  try { created = createFrom(envId, b.create ?? { type: 'empty' }) } catch (e) { db.run('DELETE FROM projects WHERE id=?', id); throw e }
  // Como en Railway: repos y templates arrancan solos; función y bucket quedan para revisar.
  const deployed = b.deploy ? engine.deployEnv(envId) : []
  return { id, env: envId, created, deployed }
})
app.patch('/api/projects/:id', async r => {
  const p = db.project(params(r).id) ?? missing('El proyecto'), b = r.body as any
  if (b.name !== undefined) db.run('UPDATE projects SET name=? WHERE id=?', title(b.name), p.id)
  if (b.previews !== undefined) {
    db.savePreviews(p.id, { on: !!b.previews, skip: [] })
    if (b.previews) void previews.tick(); else for (const e of db.envs(p.id)) if (e.pr) await engine.destroyEnv(e)
  }
  return { ok: true }
})
app.delete('/api/projects/:id', async r => {
  const p = db.project(params(r).id) ?? missing('El proyecto')
  if ((r.body as any)?.confirm !== p.name) bad('Escribí el nombre del proyecto para confirmar')
  for (const e of db.envs(p.id)) await engine.destroyEnv(e)
  db.run('DELETE FROM projects WHERE id=?', p.id); return { ok: true }
})
app.post('/api/projects/:id/envs', async r => {
  const p = db.project(params(r).id) ?? missing('El proyecto'), { name, from } = r.body as any, n = title(name)
  if (db.envs(p.id).some(e => slug(e.name) === slug(n))) bad('Ya hay un entorno con ese nombre')
  const src = from ? db.env(from) : null
  if (src && src.project_id !== p.id) bad('El entorno no existe')
  const id = src ? copyEnv(src, n) : db.insertEnv(p.id, n)
  return { id }
})
app.get('/api/envs/:id', async (r): Promise<EnvView> => {
  const e = env(r), p = db.project(e.project_id)!, list = db.services(e.id)
  return { env: { id: e.id, name: e.name, shared: e.shared }, services: list.map(s => view(s, p.name, e.name)), edges: list.flatMap(s => references(s, list).map(to => ({ from: s.id, to }))), changes: list.flatMap(diff) }
})
app.delete('/api/envs/:id', async r => {
  const e = env(r)
  if (!e.pr && db.envs(e.project_id).filter(x => !x.pr).length < 2) bad('Un proyecto necesita al menos un entorno')
  if ((r.body as any)?.confirm !== e.name) bad('Escribí el nombre del entorno para confirmar')
  previews.dismiss(e); await engine.destroyEnv(e); return { ok: true }
})
app.put('/api/envs/:id/shared', async r => {
  const e = env(r), o: Record<string, string> = {}
  for (const [k, v] of Object.entries((r.body as any).vars ?? {})) { if (!isVarName(k) || typeof v !== 'string') bad(`Variable inválida: ${k}`); o[k] = v as string }
  db.saveShared(e.id, o); return { ok: true }
})
app.post('/api/envs/:id/services', async r => { const e = env(r), b = r.body as any, created = createFrom(e.id, b.create); return { created, deployed: b.deploy ? engine.deployEnv(e.id, created) : [] } })
app.post('/api/envs/:id/deploy', async r => ({ deployed: engine.deployEnv(env(r).id) }))
app.post('/api/envs/:id/discard', async r => {
  for (const s of db.services(env(r).id)) if (s.deployed) db.saveConfig(s.id, s.deployed); else await engine.destroyService(s)
  return { ok: true }
})

/* ---------- Servicios ---------- */
app.patch('/api/services/:id', async r => {
  const s = svc(r), b = r.body as any
  if (b.x !== undefined && Number.isFinite(b.x) && Number.isFinite(b.y)) db.run('UPDATE services SET x=?, y=? WHERE id=?', b.x, b.y, s.id)
  if (b.group !== undefined) db.run('UPDATE services SET grp=? WHERE id=?', b.group === null ? null : title(b.group), s.id)
  if (b.name !== undefined) {
    const n = checkName(s.env_id, b.name, s.id)
    db.tx(() => {
      for (const o of db.services(s.env_id)) for (const key of ['config', 'deployed'] as const) {
        const c = o[key]; if (!c) continue
        const next = { ...c, vars: Object.fromEntries(Object.entries(c.vars).map(([k, v]) => [k, renameRefs(v, s.name, n)])), args: c.args.map(a => renameRefs(a, s.name, n)), files: c.files.map(f => ({ ...f, content: renameRefs(f.content, s.name, n) })) }
        ;(key === 'config' ? db.saveConfig : db.saveDeployed)(o.id, next)
      }
      db.run('UPDATE services SET name=? WHERE id=?', n, s.id)
    })
  }
  if (b.config) {
    const c = applyPatch(s.config, b.config), taken = takenDomains(s.id)
    for (const d of c.domains) if (taken.has(d) || d === process.env.PANEL_DOMAIN) bad(`${d} ya lo usa otro servicio`)
    db.saveConfig(s.id, c)
  }
  return { ok: true }
})
app.delete('/api/services/:id', async r => { const s = svc(r); if ((r.body as any)?.confirm !== s.name) bad('Escribí el nombre del servicio para confirmar'); await engine.destroyService(s); return { ok: true } })
app.post('/api/services/:id/duplicate', async r => ({ id: duplicate(svc(r)) }))
app.post('/api/services/:id/domain', async r => {
  const s = svc(r), d = generatedDomain(s.name, db.env(s.env_id)!.name, takenDomains())
  db.saveConfig(s.id, { ...s.config, domains: [...s.config.domains, d] }); return { domain: d }
})
app.post('/api/services/:id/tcp', async r => {
  const s = svc(r), { port } = r.body as any
  if (port === null) { db.saveConfig(s.id, { ...s.config, tcp: null }); return { ok: true } }
  if (!Number.isInteger(port) || port < 1 || port > 65535) bad('Puerto inválido')
  if (s.config.replicas > 1) bad('Los servicios con proxy TCP sólo pueden tener 1 réplica')
  db.saveConfig(s.id, { ...s.config, tcp: { port, hostPort: s.config.tcp?.hostPort ?? freeTcpPort() } }); return { ok: true }
})
app.get('/api/services/:id/resolved', async r => { const s = svc(r), e = db.env(s.env_id)!; return new Resolver(db.services(e.id), e, db.project(e.project_id)!.name).vars(s) })
app.get('/api/services/:id/deployments', async r => db.deployments(svc(r).id).map(({ config, base, repoFile, containers, ...d }) => ({ ...d, builder: config.source.type, replicas: config.replicas })))
app.get('/api/services/:id/metrics', async r => {
  const min = Math.min(10080, Math.max(5, Number((r.query as any).minutes) || 15)), size = Math.max(1, Math.round(min * 60_000 / 180))
  return db.all('SELECT MAX(ts) ts, AVG(cpu) cpu, AVG(mem) mem, AVG(rx) rx, AVG(tx) tx, MAX(disk) disk FROM metrics WHERE service_id=? AND ts>? GROUP BY ts/? ORDER BY ts', svc(r).id, Date.now() - min * 60_000, size)
})
app.post('/api/services/:id/deploy', async r => ({ deployed: engine.deployEnv(svc(r).env_id, [svc(r).id]) }))
app.post('/api/deployments/:id/:action', async r => {
  const d = db.deployment(params(r).id) ?? missing('El deploy'), s = db.service(d.service_id)!
  switch (params(r).action) {
    case 'redeploy': case 'rollback': return { deployed: [engine.enqueue(s, { message: d.message, via: params(r).action, config: d.base, repoFile: d.repoFile, image: d.config.source.type === 'image' ? null : d.image, sha: d.sha, author: d.author })] }
    case 'wake': if (!await sleeper.wake(s.id)) bad('El servicio no pudo arrancar. Revisá sus logs.'); return { ok: true }
    case 'restart': if (!d.containers.length) bad('Este deploy no está corriendo'); await engine.restart(d); return { ok: true }
    case 'remove': if (!d.containers.length) bad('Este deploy no está corriendo'); await engine.stopDeployment(d); return { ok: true }
    default: return missing('La acción')
  }
})
app.get('/api/services/:id/upload-token', async r => ({ token: svc(r).token }))
app.post('/api/upload/:id', { bodyLimit: 500e6 }, async r => {
  const s = db.service(params(r).id), t = /^Bearer (\w+)$/.exec(r.headers.authorization ?? '')?.[1]
  if (!s || !t || !same(t, s.token)) throw Object.assign(new Error('Token inválido'), { statusCode: 401 })
  if (s.config.source.type !== 'upload') bad('Este servicio no acepta archivos subidos')
  const f = uploadFile(s.id); fs.mkdirSync(path.dirname(f), { recursive: true })
  let size = 0
  try {
    await pipeline(r.body as any, async function* (src: AsyncIterable<Buffer>) { for await (const c of src) { size += c.length; if (size > 500e6) bad('El máximo para subir es 500 MB'); yield c } }, fs.createWriteStream(`${f}.part`, { mode: 0o600 }))
    fs.renameSync(`${f}.part`, f)
  } finally { fs.rmSync(`${f}.part`, { force: true }) }
  return { deployed: engine.enqueue(s, { message: 'Subido desde tu computadora', via: 'CLI' }) }
})

/* ---------- Bases de datos ---------- */
data.routes(app); pg.routes(app); files.routes(app)
railway.routes(app)
cloudflare.routes(app); tools.init(app); mcp.routes(app); agent.routes(app)

/* ---------- Buckets: la API HTTP del filer, desde adentro del contenedor ---------- */
function objectPath(s: Service, key: unknown): string {
  const k = String(key ?? '').replace(/^\/+/, '')
  if (k.length > 900 || k.split('/').some(x => x === '..' || x === '.') || /[\0\r\n]/.test(k)) bad('Nombre de archivo inválido')
  return `http://127.0.0.1:8888/buckets/${running(s).config.vars.BUCKET}/${k.split('/').map(encodeURIComponent).join('/')}`
}
const bucket = (r: FastifyRequest) => { const s = svc(r); return s.kind === 'bucket' ? s : bad('Este servicio no es un bucket') }
app.get('/api/services/:id/files', async r => {
  const s = bucket(r), url = objectPath(s, (r.query as any).path)
  const x = await exec(running(s).containers[0], ['curl', '-sf', '-H', 'Accept: application/json', `${url.replace(/\/?$/, '/')}?limit=1000`])
  if (x.code) return []
  return ((JSON.parse(String(x.out)).Entries ?? []) as any[]).filter(e => !e.FullPath.split('/').pop().startsWith('.')).map(e => ({ name: e.FullPath.split('/').pop(), dir: !!(e.Mode & 0x80000000) || (e.Mode >>> 0) >= 2 ** 31, size: e.FileSize ?? e.chunks?.reduce((a: number, c: any) => a + (c.size ?? 0), 0) ?? 0, modified: e.Mtime }))
})
app.put('/api/services/:id/files', { bodyLimit: 200e6 }, async r => {
  const s = bucket(r), url = objectPath(s, (r.query as any).path), c = docker.getContainer(running(s).containers[0])
  const len = Number(r.headers['content-length'])
  if (!(len >= 0) || len > 200e6) bad('Desde el panel se pueden subir hasta 200 MB. Para archivos más grandes usá la API S3.')
  const ex = await c.exec({ Cmd: ['sh', '-c', 'head -c "$N" | curl -sf -X PUT -H "Content-Type: $T" --data-binary @- "$U"'], Env: [`U=${url}`, `N=${len}`, `T=${String((r.query as any).type || 'application/octet-stream').replace(/[^\w/.+-]/g, '')}`], AttachStdin: true, AttachStdout: true, AttachStderr: true })
  const st = await ex.start({ hijack: true, stdin: true }); st.resume()
  const done = new Promise<void>((ok, no) => { st.on('end', ok); st.on('close', ok); st.on('error', no) })
  for await (const b of r.body as any) if (!st.write(b)) await new Promise<void>(k => st.once('drain', k))
  await done
  if ((await ex.inspect()).ExitCode) bad('No se pudo guardar el archivo')
  return { ok: true }
})
app.get('/api/services/:id/file', async (r, rep) => {
  const s = bucket(r), url = objectPath(s, (r.query as any).path), x = await exec(running(s).containers[0], ['curl', '-sf', url], { max: 200e6, timeout: 120_000 })
  if (x.code) missing('El archivo')
  return rep.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(url.split('/').pop() ? decodeURIComponent(url.split('/').pop()!) : 'file')}`).type('application/octet-stream').send(x.out)
})
app.delete('/api/services/:id/files', async r => {
  const s = bucket(r), key = String((r.query as any).path ?? '').replace(/^\/+|\/+$/g, ''); if (!key) bad('Elegí un archivo')
  if ((await exec(running(s).containers[0], ['curl', '-sf', '-X', 'DELETE', `${objectPath(s, key)}?recursive=true`])).code) bad('No se pudo borrar el archivo')
  return { ok: true }
})

/* ---------- Ajustes y GitHub ---------- */
app.get('/api/templates', async () => templateViews())
app.get('/api/server', async r => ({ cpus: os.cpus().length, memMb: Math.floor(os.totalmem() / 1048576), baseDomain: cfg.BASE_DOMAIN, scheme: cfg.PUBLIC_SCHEME, port: cfg.PUBLIC_PORT, tcpHost: cfg.TCP_HOST, prefix: cfg.PREFIX, github: github.connected(), githubApp: github.app()?.url ?? null, webhookSecret: webhookSecret(), webhookUrl: `${r.protocol}://${r.headers.host}/webhooks/github` }))
function webhookSecret() { let s = db.setting('webhook_secret'); if (!s) db.setSetting('webhook_secret', s = crypto.randomBytes(24).toString('hex')); return s }
app.put('/api/github', async r => {
  const { token } = r.body as any
  if (!token) { github.disconnect(); return { login: null } }
  if (typeof token !== 'string' || !/^[\w-]{20,300}$/.test(token.trim())) bad('Eso no parece un token de GitHub')
  const u = await github.checkToken(token.trim()).catch(e => bad(e.message))
  db.setSetting('github_token', token.trim()); db.setSetting('github_login', u.login); return { login: u.login }
})
const appState = new Map<string, number>()
app.get('/api/github/app/manifest', async r => { const st = crypto.randomBytes(16).toString('hex'); appState.set(st, Date.now() + 3600_000); return { url: `https://github.com/settings/apps/new?state=${st}`, manifest: github.manifest(`${r.protocol}://${r.headers.host}`) } })
app.get('/api/github/app/callback', async (r, rep) => {
  const { code, state } = r.query as any
  if ((appState.get(state) ?? 0) < Date.now() || typeof code !== 'string') bad('Este link venció. Empezá de nuevo desde los ajustes del servidor.')
  appState.delete(state)
  const a = await github.convert(code).catch(e => bad(e.message))
  return rep.redirect(`https://github.com/apps/${a.slug}/installations/new`)
})
app.get('/api/github/repos', async () => github.repos().catch(e => bad(e.message)))
app.get('/api/github/branches', async r => { const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(String((r.query as any).repo)); return m ? (await github.gh(`/repos/${m[1]}/branches?per_page=100`).catch(e => bad(e.message))).map((b: any) => b.name) : [] })
app.post('/webhooks/github', async (r, rep) => {
  const raw = (r as any).raw_ as Buffer | undefined, got = String(r.headers['x-hub-signature-256'] ?? '')
  if (!raw || ![webhookSecret(), github.app()?.secret].some(k => k && same(got, `sha256=${crypto.createHmac('sha256', k).update(raw).digest('hex')}`))) return rep.code(401).send({ error: 'Firma inválida' })
  const name = (r.body as any)?.repository?.full_name
  if (r.headers['x-github-event'] === 'pull_request') void previews.tick()
  else if (name) void engine.checkRepos(`https://github.com/${name}`)
  return { ok: true }
})

/* ---------- WebSockets ---------- */
app.get('/ws/build/:id', { websocket: true }, (ws: WebSocket, r) => {
  const { id } = r.params as any, d = db.deployment(id)
  if (!d) return ws.close()
  const f = engine.buildLog(id)
  const on = (t: string) => ws.send(t), end = () => ws.close()
  if (fs.existsSync(f)) ws.send(fs.readFileSync(f, 'utf8').slice(-2e6))
  if (d.finished) return ws.close()
  engine.events.on(`log:${id}`, on); engine.events.on(`end:${id}`, end)
  ws.on('close', () => { engine.events.off(`log:${id}`, on); engine.events.off(`end:${id}`, end) })
})
app.get('/ws/logs/:id', { websocket: true }, async (ws: WebSocket, r) => {
  const d = db.deployment((r.params as any).id)
  if (!d) return ws.close()
  if (!d.containers.length) { const f = engine.oldLog(d.id); if (fs.existsSync(f)) ws.send(fs.readFileSync(f, 'utf8').slice(-2e6)); return ws.close() }
  const stops: (() => void)[] = []
  ws.on('close', () => stops.forEach(s => s()))
  let open = d.containers.length
  for (const n of d.containers) try {
    const l = await logs(n, { follow: true, tail: 1000 }); stops.push(l.stop)
    if (ws.readyState !== 1) return l.stop()
    l.stream.on('data', c => ws.readyState === 1 && ws.send(String(c))); l.stream.on('end', () => { if (!--open) ws.close() })
  } catch { if (!--open) ws.close() }
})
app.get('/ws/console/:id', { websocket: true }, async (ws: WebSocket, r) => {
  const s = db.service((r.params as any).id), d = s && db.liveDeployment(s.id), q: string[] = []
  let write: ((x: string) => void) | null = null, resize: ((c: number, w: number) => void) | null = null
  ws.on('message', m => {
    let x: any; try { x = JSON.parse(String(m)) } catch { return }
    if (typeof x.d === 'string') { if (write) write(x.d); else q.push(x.d) }
    if (Number.isInteger(x.cols) && Number.isInteger(x.rows)) resize?.(x.cols, x.rows)
  })
  if (!d?.containers[0]) { ws.send('El servicio no está corriendo.\r\n'); return ws.close() }
  try {
    const ex = await docker.getContainer(d.containers[0]).exec({ Cmd: ['/bin/sh', '-c', 'command -v bash >/dev/null && exec bash || exec sh'], Env: ['TERM=xterm-256color'], Tty: true, AttachStdin: true, AttachStdout: true, AttachStderr: true })
    const st = await ex.start({ hijack: true, stdin: true, Tty: true })
    write = x => { st.write(x) }; resize = (w, h) => { ex.resize({ w, h }).catch(() => {}) }
    q.forEach(write); ws.send('\x1b[2J\x1b[H')
    st.on('data', c => ws.readyState === 1 && ws.send(c)); st.on('end', () => ws.close()); st.on('error', () => ws.close())
    ws.on('close', () => { st.write('\x03\x04exit\n'); st.end(); st.destroy() })
  } catch (e: any) { ws.send(`${e.message}\r\n`); ws.close() }
})

const dist = path.join(cfg.ROOT, 'web/dist')
if (fs.existsSync(dist)) {
  await app.register(fstatic, { root: dist })
  app.setNotFoundHandler((r, rep) => r.method === 'GET' && !/^\/(api|mcp|ws)\b/.test(r.url) ? rep.sendFile('index.html') : rep.code(404).send({ error: 'No encontrado' }))
}
await docker.ping().catch(() => { console.error('No se pudo conectar con Docker. ¿Está corriendo y tenés permisos sobre /var/run/docker.sock?'); process.exit(1) })
await engine.start()
system.startJobs()
engine.every(Number(process.env.SLEEP_MINUTE_MS ?? 60_000) / 4, sleeper.tick); engine.every(15_000, cloudflare.tick)
await app.listen({ port: cfg.PORT, host: cfg.HOST })
console.log(`Andén escuchando en http://${cfg.HOST}:${cfg.PORT}`)
if (!hasUser()) console.log(`Código de configuración inicial: ${setupCode}`)
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => process.exit(0))
