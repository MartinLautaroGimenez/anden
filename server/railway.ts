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
  const r = await fetch(URL_, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30_000) }).catch(() => bad('Railway could not be reached'))
  const j: any = await r.json().catch(() => ({}))
  if (j.errors?.length) bad(j.errors[0].message === 'Not Authorized' ? 'Railway rejected the token. Create an account or workspace token at railway.com/account/tokens.' : `Railway: ${j.errors[0].message}`)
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
  RAILWAY_PROJECT_NAME: 'ANDEN_PROJECT_NAME', RAILWAY_ENVIRONMENT_NAME: 'ANDEN_ENVIRONMENT_NAME', RAILWAY_ENVIRONMENT: 'ANDEN_ENVIRONMENT_NAME', RAILWAY_SERVICE_NAME: 'ANDEN_SERVICE_NAME', RAILWAY_SERVICE_ID: 'ANDEN_SERVICE_ID',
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
  log('Reading the project from Railway')
  const d = await call(token, Q.env, { p, e }), inst = nodes(d.environment.serviceInstances), vols = nodes(d.environment.volumeInstances), trig = nodes(d.environment.deploymentTriggers)
  const vars = new Map<string | null, Record<string, string>>()
  for (const s of [null, ...inst.map(i => i.serviceId)]) vars.set(s, (await call(token, Q.vars, { p, e, s, u: true })).variables ?? {})
  const pid = db.newId(); db.insertProject(pid, String(d.project.name).slice(0, 60) || 'Railway')
  const names = new Map<string, string>(), made: { i: any; id: string; kind: string | null }[] = []
  const clean = (o: Record<string, string>, who: string) => Object.fromEntries(Object.entries(o).filter(([k, v]) => { if (k.startsWith('RAILWAY_')) return false; const ok = isVarName(k) && typeof v === 'string'; if (!ok) warn(`${who}: variable ${k} was skipped`); return ok }))
  const envId = db.insertEnv(pid, String(d.environment.name).slice(0, 60) || 'production')
  j.project = pid; j.env = envId
  for (const i of inst) {
    const kind = i.source?.image ? dbKind(i.source.image) : null
    if (!i.source?.image && !i.source?.repo) { warn(`${i.serviceName}: it has no repository or image connected, so it was not imported`); continue }
    if (/railwayapp\/function/i.test(i.source.image ?? '')) { warn(`${i.serviceName}: Railway functions must be recreated by hand. Create a Function and paste the code.`); continue }
    const [id] = kind ? createFrom(envId, { type: 'template', id: kind }) : createFrom(envId, i.source.repo ? { type: 'repo', repo: i.source.repo, branch: trig.find(t => t.serviceId === i.serviceId)?.branch ?? '' } : { type: 'image', image: i.source.image })
    const used = new Set(db.services(envId).filter(s => s.id !== id).map(s => slug(s.name))), base = String(i.serviceName).normalize('NFD').replace(/[^\p{L}\p{N} _-]+/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 36) || 'service'
    let n = base; for (let k = 2; used.has(slug(n)); k++) n = `${base}-${k}`
    db.run('UPDATE services SET name=? WHERE id=?', n, id); names.set(i.serviceName, n); made.push({ i, id, kind })
  }
  for (const { i, id, kind } of made) {
    const s = db.service(id)!; let c: Config = s.config
    const put = (x: Record<string, any>) => { for (const [k, v] of Object.entries(x)) if (v !== null && v !== undefined && v !== '') try { c = applyPatch(c, { [k]: v }) } catch (err: any) { warn(`${s.name}: ${k} was not imported (${err.message})`) } }
    const own = Object.fromEntries(Object.entries(clean(vars.get(i.serviceId)!, s.name)).map(([k, v]) => [k, translate(v, names)]))
    if (kind) {
      if (kind === 'postgres') {
        const major = Math.max(17, Number(/:(?:pg)?(\d+)/.exec(i.source.image)?.[1] ?? 0)), vec = /vector/i.test(i.source.image)
        c = { ...c, source: { type: 'image', image: vec ? `pgvector/pgvector:pg${major}` : `postgres:${major}-alpine` }, ...(major >= 18 ? { volumes: [{ name: 'postgres-volume', mount: '/var/lib/postgresql' }], vars: { ...c.vars, PGDATA: `/var/lib/postgresql/${major}/docker` } } : {}) }
        if (/postgis|timescale/i.test(i.source.image)) warn(`${s.name}: it uses ${i.source.image}. If your data needs its extensions, change the image before copying it.`)
      } else if (data) warn(`${s.name}: only Postgres data is copied. This database starts empty.`)
    } else {
      put({
        vars: own, rootDir: i.rootDirectory, build: i.buildCommand, start: i.startCommand, preDeploy: Array.isArray(i.preDeployCommand) ? i.preDeployCommand.join(' && ') : i.preDeployCommand, cron: i.cronSchedule, healthPath: i.healthcheckPath, healthTimeout: i.healthcheckTimeout, watch: i.watchPatterns,
        restart: { ALWAYS: 'always', NEVER: 'no' }[i.restartPolicyType as string] ?? 'on-failure', sleep: i.sleepApplication ? 10 : 0,
        volumes: vols.filter(v => v.serviceId === i.serviceId).map(v => ({ name: v.volume?.name ?? 'data', mount: v.mountPath })),
      })
      if (c.volumes.length) warn(`${s.name}: its volume starts empty; the files stay on Railway`)
      if (i.dockerfilePath && !/^\/?Dockerfile$/.test(i.dockerfilePath)) warn(`${s.name}: it uses ${i.dockerfilePath}. Andén expects a file called Dockerfile in the root directory.`)
      const dom = [...i.domains.serviceDomains, ...i.domains.customDomains]
      if (dom.length) { c = { ...c, domains: [generatedDomain(s.name, d.environment.name, takenDomains(id))] }; const port = dom.find(x => x.targetPort)?.targetPort; if (port) put({ port }) }
      for (const x of i.domains.customDomains) warn(`${s.name}: ${x.domain} still points to Railway. Add it in Settings when you are ready to switch.`)
    }
    db.saveConfig(id, c)
  }
  const shared = Object.fromEntries(Object.entries(clean(vars.get(null)!, 'Shared')).map(([k, v]) => [k, translate(v, names)])); db.saveShared(envId, shared)
  const all = db.services(envId)
  for (const s of all) for (const [k, v] of Object.entries(s.config.vars)) for (const m of v.matchAll(REF)) {
    const t = m[1] && m[1] !== 'shared' ? all.find(x => x.name === m[1]) : s
    if (m[1] === 'shared' ? !(m[2] in shared) : !t || !(m[2] in t.config.vars || m[2] in providedVars(t, '', ''))) warn(`${s.name}: ${k} uses ${m[0]}, which does not exist here`)
  }
  if (nodes(d.project.buckets).length) warn('Buckets are not imported. Create a Bucket and copy the files with an S3 client.')
  log(`Created ${made.length} service${made.length === 1 ? '' : 's'}`)
  if (data) for (const { i, id } of made.filter(m => m.kind === 'postgres')) try {
    const src = (await call(token, Q.vars, { p, e, s: i.serviceId, u: false })).variables, url = String(src.DATABASE_PUBLIC_URL ?? ''), s = db.service(id)!
    if (!/^postgres(ql)?:\/\//.test(url) || /\/\/[^/]*@:/.test(url)) { warn(`${s.name}: turn on public networking for this database in Railway to copy its data`); continue }
    log(`Starting ${s.name}`); const [dep] = engine.deployEnv(envId, [id]); await engine.wait(dep)
    const live = db.deployment(dep)!; if (live.status !== 'ACTIVE') { warn(`${s.name}: it could not start (${live.error})`); continue }
    log(`Copying the data of ${s.name}`)
    const r = await exec(live.containers[0], ['sh', '-c', 'f=/tmp/import.dump; trap "rm -f $f" EXIT; PGCONNECT_TIMEOUT=20 pg_dump "$SRC" -Fc --no-owner --no-privileges -f $f && pg_restore -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges --single-transaction --exit-on-error $f'], { env: [`SRC=${url}`], timeout: 3 * 3600_000 })
    if (r.code) warn(`${s.name}: the data could not be copied. ${r.err.trim().replaceAll(url, '[url]').slice(-300)}`); else log(`${s.name}: data copied`)
  } catch (err: any) { warn(`${i.serviceName}: the data could not be copied. ${err.message}`) }
  log('Finished')
}
export function routes(app: FastifyInstance) {
  const tok = (b: any): string => typeof b?.token === 'string' && /^[\w-]{20,200}$/.test(b.token.trim()) ? b.token.trim() : bad('That does not look like a Railway token')
  app.post('/api/railway/projects', async r => list(tok(r.body)))
  app.post('/api/railway/import', async r => {
    const b = r.body as any, t = tok(b), j: Job = { id: db.newId(), log: [], warnings: [], done: false, error: null, project: null, env: null }
    if (typeof b.project !== 'string' || typeof b.env !== 'string') bad('Choose a project')
    if ([...jobs.values()].some(x => !x.done)) bad('There is already an import in progress')
    jobs.set(j.id, j); void run(j, t, b.project, b.env, !!b.data).catch(e => { j.error = e.message }).finally(() => { j.done = true })
    return { id: j.id }
  })
  app.get('/api/railway/jobs/:id', async r => jobs.get((r.params as any).id) ?? bad('Import not found'))
}
