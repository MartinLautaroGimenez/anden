/** Importa un entorno de Railway: servicios, variables, referencias y datos de Postgres. Sólo lee; el token no se guarda. */
import type { FastifyInstance } from 'fastify'
import * as db from './db.ts'
import * as engine from './engine.ts'
import { exec } from './docker.ts'
import { createFrom, takenDomains } from './create.ts'
import { applyPatch, bad, generatedDomain, isVarName, providedVars, slug } from './model.ts'
import { PRIVATE_SUFFIX } from './config.ts'
import type { Config } from './types.ts'

const URL_ = process.env.RAILWAY_API ?? 'https://backboard.railway.com/graphql/v2'
export const Q = {
  workspaces: 'query{apiToken{workspaces{id name}}}',
  projects: 'query($w:String,$a:String){projects(workspaceId:$w,first:100,after:$a){pageInfo{hasNextPage endCursor} edges{node{id name environments(first:50){edges{node{id name isEphemeral}}}}}}}',
  env: 'query($p:String!,$e:String!){project(id:$p){name buckets(first:50){edges{node{name}}}} environment(id:$e,projectId:$p){name deploymentTriggers(first:200){edges{node{serviceId branch}}} volumeInstances(first:200){edges{node{serviceId mountPath volume{name}}}} serviceInstances(first:200){edges{node{serviceId serviceName buildCommand startCommand preDeployCommand cronSchedule healthcheckPath healthcheckTimeout restartPolicyType rootDirectory dockerfilePath watchPatterns sleepApplication source{image repo} domains{serviceDomains{domain targetPort} customDomains{domain targetPort}}}}}}}',
  vars: 'query($p:String!,$e:String!,$s:String,$u:Boolean){variables(projectId:$p,environmentId:$e,serviceId:$s,unrendered:$u)}',
}
async function call(token: string, query: string, variables: object = {}): Promise<any> {
  const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) }).catch(() => bad('No se pudo conectar con Railway'))
  const j: any = await r.json().catch(() => ({}))
  if (j.errors?.length) bad(j.errors[0].message === 'Not Authorized' ? 'Railway rechazó el token. Creá un token de cuenta o de workspace en railway.com/account/tokens.' : `Railway: ${j.errors[0].message}`)
  if (!r.ok) bad(`Railway: error ${r.status}`)
  return j.data
}
const nodes = (c: any): any[] => (c?.edges ?? []).map((e: any) => e.node)
async function list(token: string) {
  const ws: { id: string | null; name: string }[] = await call(token, Q.workspaces).then(d => d.apiToken.workspaces, () => []), out: any[] = []
  for (const w of ws.length ? ws : [{ id: null, name: '' }]) for (let a: string | null = null, more = true; more;) {
    const p: any = (await call(token, Q.projects, { w: w.id, a })).projects
    out.push(...nodes(p).map(x => ({ id: x.id, name: x.name, workspace: w.name, envs: nodes(x.environments).filter(e => !e.isEphemeral).map(e => ({ id: e.id, name: e.name })) })))
    more = p.pageInfo.hasNextPage; a = p.pageInfo.endCursor
  }
  return out
}

const NAMES: Record<string, string> = {
  RAILWAY_PRIVATE_DOMAIN: 'ANDEN_PRIVATE_DOMAIN', RAILWAY_PUBLIC_DOMAIN: 'ANDEN_PUBLIC_DOMAIN', RAILWAY_STATIC_URL: 'ANDEN_PUBLIC_DOMAIN', RAILWAY_TCP_PROXY_DOMAIN: 'ANDEN_TCP_PROXY_DOMAIN', RAILWAY_TCP_PROXY_PORT: 'ANDEN_TCP_PROXY_PORT',
  RAILWAY_PROJECT_NAME: 'ANDEN_PROJECT_NAME', RAILWAY_ENVIRONMENT_NAME: 'ANDEN_ENVIRONMENT_NAME', RAILWAY_ENVIRONMENT: 'ANDEN_ENVIRONMENT_NAME', RAILWAY_SERVICE_NAME: 'ANDEN_SERVICE_NAME', RAILWAY_SERVICE_ID: 'ANDEN_SERVICE_ID', RAILWAY_VOLUME_NAME: 'ANDEN_VOLUME_NAME', RAILWAY_VOLUME_MOUNT_PATH: 'ANDEN_VOLUME_MOUNT_PATH',
  DATABASE_PUBLIC_URL: 'DATABASE_URL', MYSQL_PUBLIC_URL: 'MYSQL_URL', REDIS_PUBLIC_URL: 'REDIS_URL', MONGO_PUBLIC_URL: 'MONGO_URL',
}
const REF = /\$\{\{\s*(?:([^{}]+?)\s*\.\s*)?([A-Za-z_]\w*)\s*\}\}/g
/** Pasa las referencias de Railway a las de Andén; `names` lleva de nombre viejo a nuevo. */
export function translate(v: string, names: Map<string, string>): string {
  const byHost = new Map([...names].map(([a, z]) => [slug(a), slug(z)]))
  return v.replace(REF, (_m, s: string | undefined, n: string) => `\${{${s ? `${names.get(s.replace(/^["']|["']$/g, '')) ?? s}.` : ''}${NAMES[n] ?? n}}}`)
    .replace(/\b([a-z0-9-]+)\.railway\.internal\b/g, (m, h: string) => byHost.has(h) ? `${byHost.get(h)}.${PRIVATE_SUFFIX}` : m)
}
const dbKind = (image: string) => /postg(res|is)|pgvector|timescale/i.test(image) ? 'postgres' : /mysql/i.test(image) ? 'mysql' : /redis|valkey/i.test(image) ? 'redis' : /mongo/i.test(image) ? 'mongo' : null

interface Job { id: string; log: string[]; warnings: string[]; done: boolean; error: string | null; project: string | null; env: string | null }
const jobs = new Map<string, Job>()
async function run(j: Job, token: string, p: string, e: string, data: boolean) {
  const log = (t: string) => { j.log.push(t) }, warn = (t: string) => { j.warnings.push(t) }
  log('Leyendo el proyecto de Railway')
  const d = await call(token, Q.env, { p, e }), inst = nodes(d.environment.serviceInstances), vols = nodes(d.environment.volumeInstances), trig = nodes(d.environment.deploymentTriggers)
  const vars = new Map<string | null, Record<string, string>>()
  for (const s of [null, ...inst.map(i => i.serviceId)]) vars.set(s, (await call(token, Q.vars, { p, e, s, u: true })).variables ?? {})
  const pid = db.newId(); db.insertProject(pid, String(d.project.name).slice(0, 60) || 'Railway')
  const names = new Map<string, string>(), made: { i: any; id: string; kind: string | null }[] = []
  const clean = (o: Record<string, string>, who: string) => Object.fromEntries(Object.entries(o).filter(([k, v]) => { if (k.startsWith('RAILWAY_')) return false; const ok = isVarName(k) && typeof v === 'string'; if (!ok) warn(`${who}: la variable ${k} se omitió`); return ok }))
  const envId = db.insertEnv(pid, String(d.environment.name).slice(0, 60) || 'production')
  j.project = pid; j.env = envId
  for (const i of inst) {
    const kind = i.source?.image ? dbKind(i.source.image) : null
    if (!i.source?.image && !i.source?.repo) { warn(`${i.serviceName}: no tiene un repositorio ni una imagen conectados, así que no se importó`); continue }
    if (/railwayapp\/function/i.test(i.source.image ?? '')) { warn(`${i.serviceName}: las funciones de Railway hay que recrearlas a mano. Creá una Función y pegá el código.`); continue }
    const [id] = kind ? createFrom(envId, { type: 'template', id: kind }) : createFrom(envId, i.source.repo ? { type: 'repo', repo: i.source.repo, branch: trig.find(t => t.serviceId === i.serviceId)?.branch ?? '' } : { type: 'image', image: i.source.image })
    const used = new Set(db.services(envId).filter(s => s.id !== id).map(s => slug(s.name))), base = String(i.serviceName).normalize('NFD').replace(/[^\p{L}\p{N} _-]+/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 36) || 'service'
    let n = base; for (let k = 2; used.has(slug(n)); k++) n = `${base}-${k}`
    db.run('UPDATE services SET name=? WHERE id=?', n, id); names.set(i.serviceName, n); made.push({ i, id, kind })
  }
  for (const { i, id, kind } of made) {
    const s = db.service(id)!; let c: Config = s.config
    const put = (x: Record<string, any>) => { for (const [k, v] of Object.entries(x)) if (v !== null && v !== undefined && v !== '') try { c = applyPatch(c, { [k]: v }) } catch (err: any) { warn(`${s.name}: ${k} no se importó (${err.message})`) } }
    const own = Object.fromEntries(Object.entries(clean(vars.get(i.serviceId)!, s.name)).map(([k, v]) => [k, translate(v, names)]))
    if (kind) {
      if (kind === 'postgres') {
        const major = Math.max(17, Number(/:(?:pg)?(\d+)/.exec(i.source.image)?.[1] ?? 0)), vec = /vector/i.test(i.source.image)
        c = { ...c, source: { type: 'image', image: vec ? `pgvector/pgvector:pg${major}` : `postgres:${major}-alpine` }, ...(major >= 18 ? { volumes: [{ name: 'postgres-volume', mount: '/var/lib/postgresql' }], vars: { ...c.vars, PGDATA: `/var/lib/postgresql/${major}/docker` } } : {}) }
        if (/postgis|timescale/i.test(i.source.image)) warn(`${s.name}: usa ${i.source.image}. Si tus datos necesitan sus extensiones, cambiá la imagen antes de copiarlos.`)
      } else if (data) warn(`${s.name}: sólo se copian datos de Postgres. Esta base empieza vacía.`)
    } else {
      put({
        vars: own, rootDir: i.rootDirectory, build: i.buildCommand, start: i.startCommand, preDeploy: Array.isArray(i.preDeployCommand) ? i.preDeployCommand.join(' && ') : i.preDeployCommand, cron: i.cronSchedule, healthPath: i.healthcheckPath, healthTimeout: i.healthcheckTimeout, watch: i.watchPatterns,
        restart: { ALWAYS: 'always', NEVER: 'no' }[i.restartPolicyType as string] ?? 'on-failure', sleep: i.sleepApplication ? 10 : 0,
        volumes: vols.filter(v => v.serviceId === i.serviceId).map(v => ({ name: v.volume?.name ?? 'data', mount: v.mountPath })),
      })
      if (c.volumes.length) warn(`${s.name}: su volumen empieza vacío; los archivos quedan en Railway`)
      if (i.dockerfilePath && !/^\/?Dockerfile$/.test(i.dockerfilePath)) warn(`${s.name}: usa ${i.dockerfilePath}. Andén espera un archivo llamado Dockerfile en la carpeta raíz.`)
      const dom = [...i.domains.serviceDomains, ...i.domains.customDomains]
      if (dom.length) { c = { ...c, domains: [generatedDomain(s.name, d.environment.name, takenDomains(id))] }; const port = dom.find(x => x.targetPort)?.targetPort; if (port) put({ port }) }
      for (const x of i.domains.customDomains) warn(`${s.name}: ${x.domain} todavía apunta a Railway. Agregalo en Ajustes cuando quieras hacer el cambio.`)
    }
    db.saveConfig(id, c)
  }
  const shared = Object.fromEntries(Object.entries(clean(vars.get(null)!, 'Compartidas')).map(([k, v]) => [k, translate(v, names)])); db.saveShared(envId, shared)
  const all = db.services(envId)
  for (const s of all) for (const [k, v] of Object.entries(s.config.vars)) for (const m of v.matchAll(REF)) {
    const t = m[1] && m[1] !== 'shared' ? all.find(x => x.name === m[1]) : s
    if (m[1] === 'shared' ? !(m[2] in shared) : !t || !(m[2] in t.config.vars || m[2] in providedVars(t, '', ''))) warn(`${s.name}: ${k} usa ${m[0]}, que no existe acá`)
  }
  if (nodes(d.project.buckets).length) warn('Los buckets no se importan. Creá un Bucket y copiá los archivos con un cliente S3.')
  log(`${made.length} servicio${made.length === 1 ? ' creado' : 's creados'}`)
  if (data) for (const { i, id } of made.filter(m => m.kind === 'postgres')) try {
    const src = (await call(token, Q.vars, { p, e, s: i.serviceId, u: false })).variables, url = String(src.DATABASE_PUBLIC_URL ?? ''), s = db.service(id)!
    if (!/^postgres(ql)?:\/\//.test(url) || /\/\/[^/]*@:/.test(url)) { warn(`${s.name}: activá la red pública de esta base en Railway para copiar sus datos`); continue }
    log(`Arrancando ${s.name}`); const [dep] = engine.deployEnv(envId, [id]); await engine.wait(dep)
    const live = db.deployment(dep)!; if (live.status !== 'ACTIVE') { warn(`${s.name}: no pudo arrancar (${live.error})`); continue }
    log(`Copiando los datos de ${s.name}`)
    const r = await exec(live.containers[0], ['sh', '-c', 'f=/tmp/import.dump; trap "rm -f $f" EXIT; PGCONNECT_TIMEOUT=20 pg_dump "$SRC" -Fc --no-owner --no-privileges -f $f && pg_restore -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --single-transaction --exit-on-error $f'], { env: [`SRC=${url}`], timeout: 3 * 3600_000 })
    if (r.code) warn(`${s.name}: no se pudieron copiar los datos. ${r.err.trim().replaceAll(url, '[url]').slice(-300)}`); else log(`${s.name}: datos copiados`)
  } catch (err: any) { warn(`${i.serviceName}: no se pudieron copiar los datos. ${err.message}`) }
  log('Terminado')
}
export function routes(app: FastifyInstance) {
  const tok = (b: any): string => typeof b?.token === 'string' && /^[\w-]{20,200}$/.test(b.token.trim()) ? b.token.trim() : bad('Eso no parece un token de Railway')
  app.post('/api/railway/projects', async r => list(tok(r.body)))
  app.post('/api/railway/import', async r => {
    const b = r.body as any, t = tok(b), j: Job = { id: db.newId(), log: [], warnings: [], done: false, error: null, project: null, env: null }
    if (typeof b.project !== 'string' || typeof b.env !== 'string') bad('Elegí un proyecto')
    if ([...jobs.values()].some(x => !x.done)) bad('Ya hay una importación en curso')
    jobs.set(j.id, j); void run(j, t, b.project, b.env, !!b.data).catch(e => { j.error = e.message }).finally(() => { j.done = true })
    return { id: j.id }
  })
  app.get('/api/railway/jobs/:id', async r => jobs.get((r.params as any).id) ?? bad('La importación no existe'))
}
