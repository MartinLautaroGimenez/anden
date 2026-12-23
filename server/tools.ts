/** Herramientas que comparten el agente del panel y el servidor MCP. Pasan por la misma API que la web y nunca devuelven valores de variables. No hay ninguna que borre. */
import crypto from 'node:crypto'
import fs from 'node:fs'
import type { FastifyInstance } from 'fastify'
import * as db from './db.ts'
import * as engine from './engine.ts'
import { logs } from './docker.ts'
import { bad } from './model.ts'
import type { Config } from './types.ts'

export interface Tool { name: string; description: string; schema: { type: 'object'; properties: Record<string, any>; required?: string[]; additionalProperties: false }; write?: boolean; /** Qué va a pasar, para pedir permiso. */ confirm?: (i: any) => string; run: (i: any) => Promise<unknown> }
export const INTERNAL = crypto.randomBytes(32).toString('hex')
let app: FastifyInstance
export const init = (a: FastifyInstance) => { app = a }
async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: object): Promise<any> {
  const r = await app.inject({ method, url: `/api${url}`, headers: { 'x-anden-internal': INTERNAL }, payload: body }), j = r.json()
  if (r.statusCode >= 400) throw new Error(j.error); return j
}

const REF = /^\s*(\$\{\{[^}]+\}\}[\s:/@.,-]*)+$/
const SECRET = /pass|secret|token|key|pwd|credential|dsn|private|salt|auth|clave|contras/i, RANDOM = /^(?=.*\d)(?=.*[a-z])[\w+/=-]{16,}$/i
const vars = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, REF.test(x) ? x : x === '' ? '(empty)' : '(hidden)']))
/** Los logs suelen repetir credenciales: se tapan las de todo el entorno. */
export function redact(text: string, values: string[]): string {
  for (const v of [...new Set(values)].filter(v => v.length >= 6).sort((a, b) => b.length - a.length)) text = text.replaceAll(v, '(hidden)').replaceAll(encodeURIComponent(v), '(hidden)')
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+@/gi, '$1(hidden)@')
}
function secrets(envId: string): string[] {
  const list = db.services(envId), e = db.env(envId)!
  return [...list.flatMap(s => [...Object.entries(s.config.vars), ...Object.entries(s.deployed?.vars ?? {})]), ...Object.entries(e.shared)].filter(([k, v]) => (SECRET.test(k) || RANDOM.test(v)) && !v.includes('${{')).map(([, v]) => v)
}
const svc = (id: string) => db.service(id) ?? bad('Service not found. Use get_environment to see the service ids.')
const env = (id: string) => db.env(id) ?? bad('Environment not found. Use list_projects to see the environment ids.')
const where = (envId: string) => { const e = env(envId); return `${db.project(e.project_id)!.name} / ${e.name}` }
const dep = (id: string) => { const d = db.deployment(id) ?? bad('Deployment not found'); return { d, s: db.service(d.service_id)! } }
const str = (description: string) => ({ type: 'string', description })
const SID = str('Service id'), EID = str('Environment id'), DID = str('Deployment id')
const obj = (properties: Record<string, any>, ...required: string[]): Tool['schema'] => ({ type: 'object', properties, required, additionalProperties: false })
const safe = (c: Config) => { const { vars: v, files, source, ...rest } = c; return { source, ...rest, variables: vars(v), files: files.map(f => f.path) } }

const SETTINGS = {
  port: { type: ['integer', 'null'], description: 'Port the app listens on; null detects it' }, start: str('Start command'), build: str('Build command'), preDeploy: str('Command to run before each deploy, e.g. migrations'), rootDir: str('Folder inside the repository'), outputDir: str('Folder with the finished static site'),
  builder: { type: 'string', enum: ['auto', 'dockerfile', 'railpack', 'static'] }, healthPath: str('Path that must respond before traffic moves, e.g. /health'), healthTimeout: { type: 'integer', description: 'Seconds' }, replicas: { type: 'integer' }, cpu: { type: 'number', description: 'vCPU limit; 0 is no limit' }, memMb: { type: 'integer', description: 'Memory limit in MB; 0 is no limit' },
  cron: str('Cron schedule in UTC; empty runs all the time'), restart: { type: 'string', enum: ['on-failure', 'always', 'no'] }, autoDeploy: { type: 'boolean' }, sleep: { type: 'integer', description: 'Minutes without visits before it sleeps; 0 never sleeps' }, volumes: { type: 'array', items: obj({ name: str('Volume name'), mount: str('Absolute path') }, 'name', 'mount') },
}
export const TOOLS: Tool[] = [
  { name: 'list_projects', description: 'Lists projects with their environments and services. Start here to get ids.', schema: obj({}), run: async () => (await call('GET', '/projects')).map((p: any) => ({ id: p.id, name: p.name, environments: p.envs.map((e: any) => ({ id: e.id, name: e.name })), services: p.services.map((s: any) => `${s.name}: ${s.status}`) })) },
  { name: 'get_environment', description: 'Shows the services of an environment: status, domains, last error, how they depend on each other, and changes waiting to be deployed.', schema: obj({ env_id: EID }, 'env_id'), run: async i => { env(i.env_id); const v = await call('GET', `/envs/${i.env_id}`); return { name: where(i.env_id), shared_variables: Object.keys(v.env.shared), services: v.services.map((s: any) => ({ id: s.id, name: s.name, kind: s.kind, status: s.status, private_host: `${s.slug}.anden.internal`, domains: s.config.domains, last_error: s.latest?.error ?? null })), depends_on: v.edges, pending_changes: v.changes.map((c: any) => `${c.name}: ${c.type === 'new' ? 'new service' : c.field}`) } } },
  { name: 'get_service', description: 'Shows the settings of a service, its variable names (values are hidden), the variables other services can reference as ${{Service.NAME}}, and its last deployments.', schema: obj({ service_id: SID }, 'service_id'), run: async i => { const s = svc(i.service_id), v = (await call('GET', `/envs/${s.env_id}`)).services.find((x: any) => x.id === s.id); return { id: s.id, name: s.name, kind: s.kind, status: v.status, environment_id: s.env_id, settings: safe(s.config), ...(v.repoFile ? { overridden_by_repository_file: v.repoFile } : {}), system_variables: Object.keys(v.provided), deployments: db.deployments(s.id, 10).map(d => ({ id: d.id, status: d.status, message: d.message, commit: d.sha?.slice(0, 7) ?? null, error: d.error, created: new Date(d.created).toISOString() })) } } },
  { name: 'get_logs', description: 'Reads the logs of a deployment. "build" covers building and starting, and is where failed deploys explain themselves. "runtime" is what the running app prints. Secret values are hidden.', schema: obj({ service_id: SID, type: { type: 'string', enum: ['build', 'runtime'] }, deployment_id: str('Defaults to the latest one for build, or the running one for runtime'), lines: { type: 'integer', description: 'Lines from the end, up to 500. Default 150.' } }, 'service_id', 'type'), run: async i => {
    const s = svc(i.service_id), d = i.deployment_id ? dep(i.deployment_id).d : i.type === 'build' ? db.deployments(s.id, 1)[0] : db.liveDeployment(s.id) ?? db.deployments(s.id, 1)[0]
    if (!d || d.service_id !== s.id) bad('There is no such deployment for this service')
    let text = ''; const read = (f: string) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''
    const n = Math.min(500, Math.max(1, i.lines ?? 150))
    if (i.type === 'build') text = read(engine.buildLog(d.id)); else if (!d.containers.length) text = read(engine.oldLog(d.id)); else for (const c of d.containers) { const l = await logs(c, { follow: false, tail: n }); for await (const x of l.stream) text += x }
    const all = redact(text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ''), secrets(s.env_id)).trimEnd().split('\n'), cut = all.slice(-n).map(l => l.slice(0, 2000)).join('\n').slice(-60_000)
    return { deployment: d.id, status: d.status, error: d.error, total_lines: all.length, log: cut || '(no output)' }
  } },
  { name: 'get_metrics', description: 'CPU (vCPU), memory (bytes) and network (bytes per second) of a service.', schema: obj({ service_id: SID, minutes: { type: 'integer', description: 'How far back, up to 10080. Default 60.' } }, 'service_id'), run: async i => { const l = await call('GET', `/services/${svc(i.service_id).id}/metrics?minutes=${i.minutes ?? 60}`), k = Math.ceil(l.length / 40) || 1; return l.filter((_: any, x: number) => x % k === 0).map((m: any) => ({ time: new Date(m.ts).toISOString(), cpu: +(m.cpu ?? 0).toFixed(3), memory: Math.round(m.mem ?? 0), in: Math.round(m.rx ?? 0), out: Math.round(m.tx ?? 0), disk: m.disk })) } },
  { name: 'list_templates', description: 'Databases and apps that can be created with create_service, such as postgres, mysql, redis, mongo, n8n or supabase.', schema: obj({}), run: async () => (await call('GET', '/templates')).map((t: any) => ({ id: t.id, name: t.name, description: t.description })) },
  { name: 'create_project', description: 'Creates an empty project with a production environment.', schema: obj({ name: str('Project name') }, 'name'), write: true, run: async i => { const r = await call('POST', '/projects', { name: i.name, create: { type: 'empty' } }); return { project_id: r.id, env_id: r.env } } },
  { name: 'create_service', description: 'Adds a service to an environment. It is prepared but does not start until deploy. A template can add several services. Use a template for databases instead of an image.', schema: obj({ env_id: EID, type: { type: 'string', enum: ['repo', 'image', 'template', 'function', 'bucket'] }, repo: str('For repo: owner/name or HTTPS URL'), branch: str('For repo: branch; empty is the default one'), image: str('For image: e.g. nginx:alpine'), template: str('For template: id from list_templates'), code: str('For function: TypeScript that runs with Bun and listens on process.env.PORT'), name: str('Optional name, when a single service is created') }, 'env_id', 'type'), write: true, run: async i => {
    const { created } = await call('POST', `/envs/${env(i.env_id).id}/services`, { create: { type: i.type, repo: i.repo, branch: i.branch, image: i.image, id: i.template, code: i.code } })
    if (i.name && created.length === 1) await call('PATCH', `/services/${created[0]}`, { name: i.name })
    return created.map((id: string) => { const s = svc(id); return { id, name: s.name, variables: Object.keys(s.config.vars), domains: s.config.domains } })
  } },
  { name: 'update_service', description: 'Changes settings and variables of a service. Nothing changes in the running app until deploy. Reference other services with ${{Service Name.VARIABLE}} instead of copying values, and use generate for passwords and keys.', schema: obj({ service_id: SID, name: str('New name; references are updated'), settings: obj(SETTINGS), set: { type: 'object', additionalProperties: { type: 'string' }, description: 'Variables to add or replace' }, unset: { type: 'array', items: { type: 'string' }, description: 'Variables to remove' }, generate: { type: 'array', items: { type: 'string' }, description: 'Variables to fill with a new random secret' } }, 'service_id'), write: true, run: async i => {
    const s = svc(i.service_id), v = { ...s.config.vars, ...i.set }
    for (const k of i.unset ?? []) delete v[k]; for (const k of i.generate ?? []) v[k] = crypto.randomBytes(24).toString('base64url')
    await call('PATCH', `/services/${s.id}`, { ...(i.name ? { name: i.name } : {}), config: { ...i.settings, vars: v } }); return safe(svc(s.id).config)
  } },
  { name: 'add_domain', description: 'Gives a service a public address. It works after deploy.', schema: obj({ service_id: SID }, 'service_id'), write: true, run: i => call('POST', `/services/${svc(i.service_id).id}/domain`) },
  { name: 'deploy', description: 'Deploys the pending changes of an environment, or only the given services (even without changes, which builds their latest commit). It returns immediately; check the result with wait_for_deploy.', schema: obj({ env_id: EID, service_ids: { type: 'array', items: { type: 'string' } } }, 'env_id'), write: true,
    confirm: i => { const l = db.services(env(i.env_id).id).filter(s => i.service_ids?.length ? i.service_ids.includes(s.id) : JSON.stringify(s.config) !== JSON.stringify(s.deployed)); return `Desplegar ${l.map(s => s.name).join(', ') || 'nada'} en ${where(i.env_id)}` },
    run: async i => { const e = env(i.env_id), own = db.services(e.id).map(s => s.id); if (i.service_ids?.some((x: string) => !own.includes(x))) bad('Those services are not in this environment'); const deployed = engine.deployEnv(e.id, i.service_ids?.length ? i.service_ids : undefined); return { deployments: deployed.map(id => ({ id, service: dep(id).s.name })), ...(deployed.length ? {} : { note: 'There were no pending changes' }) } } },
  { name: 'wait_for_deploy', description: 'Waits up to two minutes for deployments to finish and returns their status. Call it again if they are still running.', schema: obj({ deployment_ids: { type: 'array', items: { type: 'string' } } }, 'deployment_ids'), run: async i => {
    const ids = i.deployment_ids as string[]; ids.forEach(dep)
    for (let n = 0; n < 240 && ids.some(x => !db.deployment(x)?.finished); n++) await new Promise(r => setTimeout(r, 500))
    return ids.map(x => { const d = db.deployment(x); return { id: x, status: d?.status ?? 'REMOVED', error: d?.error ?? null } })
  } },
  { name: 'restart', description: 'Restarts the running deployment of a service without building again.', schema: obj({ service_id: SID }, 'service_id'), write: true, confirm: i => { const s = svc(i.service_id); return `Reiniciar ${s.name} en ${where(s.env_id)}` }, run: async i => { const d = db.liveDeployment(svc(i.service_id).id) ?? bad('The service is not running'); return call('POST', `/deployments/${d.id}/restart`) } },
  { name: 'rollback', description: 'Goes back to an earlier deployment of a service, with the settings it had then. Data is not touched.', schema: obj({ deployment_id: DID }, 'deployment_id'), write: true, confirm: i => { const { d, s } = dep(i.deployment_id); return `Volver atrás ${s.name} en ${where(s.env_id)} a "${d.message}" (${new Date(d.created).toISOString().slice(0, 16).replace('T', ' ')} UTC)` }, run: i => call('POST', `/deployments/${dep(i.deployment_id).d.id}/rollback`) },
]
