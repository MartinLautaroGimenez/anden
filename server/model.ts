import type { Change, Config, Env, Service } from './types.ts'
import { BASE_DOMAIN, PRIVATE_SUFFIX, PUBLIC_PORT, PUBLIC_SCHEME, TCP_HOST } from './config.ts'

export class UserError extends Error { statusCode = 400 }
export const bad = (m: string): never => { throw new UserError(m) }

export const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'service'

export const baseConfig = (source: Config['source'], p: Partial<Config> = {}): Config => ({
  source, vars: {}, port: null, domains: [], tcp: null, volumes: [], args: [], start: '', build: '', preDeploy: '', rootDir: '',
  builder: 'auto', outputDir: '', watch: [], replicas: 1, cpu: 0, memMb: 0, cron: '', healthPath: '', healthTimeout: 120,
  restart: 'on-failure', autoDeploy: true, waitCi: false, files: [], sleep: 0, ...p,
})

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/
export const isHostname = (s: string) => HOSTNAME.test(s)
export const isVarName = (s: string) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(s)
export const isImage = (s: string) => /^[a-z0-9][a-z0-9._\-/:@]{0,250}$/i.test(s)

const str = (v: unknown, k: string, max = 2000): string => typeof v === 'string' && v.length <= max && !v.includes('\0') ? v.trim() : bad(`Valor inválido: ${k}`)
const int = (v: unknown, k: string, min: number, max: number): number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? v as number : bad(`${k} tiene que estar entre ${min} y ${max}`)

export function parseRepo(input: string): string {
  let s = input.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) s = `https://github.com/${s}`
  if (s.startsWith('file:///')) return s
  let u: URL
  try { u = new URL(s) } catch { return bad('URL de repositorio inválida') }
  if (u.protocol !== 'https:' || u.username || u.password) bad('Usá una URL https:// del repositorio, sin credenciales')
  return `https://${u.host}${u.pathname.replace(/\/+$/, '').replace(/\.git$/, '')}`
}
export function checkSource(s: any): Config['source'] {
  if (s?.type === 'repo') {
    const branch = str(s.branch, 'branch', 200)
    if (branch && (!/^[\w./-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..'))) bad('Rama inválida')
    return { type: 'repo', repo: parseRepo(str(s.repo, 'repository')), branch }
  }
  if (s?.type === 'image') { const image = str(s.image, 'image'); if (!isImage(image)) bad('Imagen de Docker inválida'); return { type: 'image', image } }
  if (s?.type === 'function') return { type: 'function', code: typeof s.code === 'string' && s.code.length <= 96_000 ? s.code : bad('El código de la función puede tener hasta 96 KB') }
  if (s?.type === 'upload') return { type: 'upload' }
  return bad('Origen inválido')
}

/** Valida y aplica sólo los campos conocidos que vienen del panel. */
export function applyPatch(cur: Config, p: Record<string, any>): Config {
  const c = structuredClone(cur)
  for (const [k, v] of Object.entries(p)) switch (k) {
    case 'source': c.source = checkSource(v); break
    case 'vars': {
      const o: Record<string, string> = {}
      for (const [n, x] of Object.entries(v ?? {})) {
        if (!isVarName(n)) bad(`Nombre de variable inválido: ${n}`)
        if (typeof x !== 'string' || x.length > 64_000 || x.includes('\0')) bad(`Valor inválido para ${n}`)
        o[n] = x as string
      }
      c.vars = o; break
    }
    case 'port': c.port = v === null ? null : int(v, 'El puerto', 1, 65535); break
    case 'domains': {
      if (!Array.isArray(v) || v.length > 20) bad('Dominios inválidos')
      c.domains = [...new Set((v as unknown[]).map(d => str(d, 'domain').toLowerCase()))]
      for (const d of c.domains) if (!isHostname(d)) bad(`Dominio inválido: ${d}`)
      break
    }
    case 'volumes': {
      if (!Array.isArray(v) || v.length > 10) bad('Volúmenes inválidos')
      c.volumes = v.map((x: any) => {
        const mount = str(x?.mount, 'ruta de montaje', 300)
        if (!/^\/[\w./-]+$/.test(mount) || mount.includes('..')) bad('La ruta de montaje tiene que ser absoluta, por ejemplo /data')
        return { name: slug(str(x?.name, 'nombre del volumen', 60)), mount }
      })
      if (new Set(c.volumes.map(x => x.name)).size !== c.volumes.length || new Set(c.volumes.map(x => x.mount)).size !== c.volumes.length) bad('Los nombres y las rutas de los volúmenes no se pueden repetir')
      break
    }
    case 'watch': c.watch = Array.isArray(v) && v.length <= 50 ? v.map(x => str(x, 'ruta vigilada', 300)).filter(Boolean) : bad('Rutas vigiladas inválidas'); break
    case 'rootDir': case 'outputDir': {
      const d = str(v, k, 300).replace(/^\/+|\/+$/g, '')
      if (d.split('/').includes('..') || !/^[\w./ -]*$/.test(d)) bad(`Valor inválido: ${k}`)
      c[k] = d; break
    }
    case 'start': case 'build': case 'preDeploy': c[k] = str(v, k); break
    case 'healthPath': { const h = str(v, k, 300); if (h && !/^\/[\w./?=&%~-]*$/.test(h)) bad('La ruta del healthcheck tiene que empezar con /'); c.healthPath = h; break }
    case 'healthTimeout': c.healthTimeout = int(v, 'El tiempo máximo del healthcheck', 5, 3600); break
    case 'cron': { const s = str(v, k, 100); if (s) parseCron(s); c.cron = s; break }
    case 'replicas': c.replicas = int(v, 'El número de réplicas', 1, 20); break
    case 'cpu': c.cpu = typeof v === 'number' && v >= 0 && v <= 256 ? v : bad('Límite de CPU inválido'); break
    case 'memMb': c.memMb = int(v, 'La memoria', 0, 4_000_000); if (c.memMb && c.memMb < 32) bad('La memoria mínima es 32 MB'); break
    case 'builder': c.builder = ['auto', 'dockerfile', 'railpack', 'static'].includes(v) ? v : bad('Constructor inválido'); break
    case 'restart': c.restart = ['on-failure', 'always', 'no'].includes(v) ? v : bad('Política de reinicio inválida'); break
    case 'files': {
      if (!Array.isArray(v) || v.length > 20) bad('Hasta 20 archivos de configuración')
      c.files = v.map((x: any) => { const p = str(x?.path, 'ruta del archivo', 300); if (!/^\/[\w./-]+[\w-]$/.test(p) || p.includes('..')) bad('La ruta del archivo tiene que ser absoluta, por ejemplo /etc/app/config.yml'); return typeof x.content === 'string' && x.content.length <= 200_000 ? { path: p, content: x.content } : bad('Los archivos de configuración pueden tener hasta 200 KB') })
      if (new Set(c.files.map(x => x.path)).size !== c.files.length) bad('Las rutas de los archivos no se pueden repetir')
      break
    }
    case 'sleep': c.sleep = int(v, 'El tiempo sin visitas', 0, 10080); break
    case 'autoDeploy': case 'waitCi': c[k] = !!v; break
    default: bad(`Ajuste desconocido: ${k}`)
  }
  if (c.volumes.length && c.replicas > 1) bad('Los servicios con volumen sólo pueden tener 1 réplica')
  if (c.tcp && c.replicas > 1) bad('Los servicios con proxy TCP sólo pueden tener 1 réplica')
  return c
}

/* ---------- Variables ---------- */
const REF = /\$\{\{\s*(?:([^{}.]+?)\s*\.\s*)?([A-Za-z_]\w*)\s*\}\}/g

export function providedVars(s: Service, projectName: string, envName: string): Record<string, string> {
  const c = s.config, o: Record<string, string> = {
    ANDEN_PROJECT_NAME: projectName, ANDEN_ENVIRONMENT_NAME: envName, ANDEN_SERVICE_NAME: s.name, ANDEN_SERVICE_ID: s.id,
    ANDEN_PRIVATE_DOMAIN: `${slug(s.name)}.${PRIVATE_SUFFIX}`,
  }
  if (c.domains[0]) { o.ANDEN_PUBLIC_DOMAIN = c.domains[0]; o.ANDEN_PUBLIC_URL = `${PUBLIC_SCHEME}://${c.domains[0]}${PUBLIC_PORT}` }
  if (c.tcp) { o.ANDEN_TCP_PROXY_DOMAIN = TCP_HOST; o.ANDEN_TCP_PROXY_PORT = String(c.tcp.hostPort) }
  if (c.volumes[0]) { o.ANDEN_VOLUME_NAME = c.volumes[0].name; o.ANDEN_VOLUME_MOUNT_PATH = c.volumes[0].mount }
  // Muchas apps se guían por las variables de Railway; sin ellas algunas guardan los datos fuera del volumen y se pierden en cada deploy.
  for (const [k, v] of Object.entries(o)) o[k.replace('ANDEN_', 'RAILWAY_')] = v
  Object.assign(o, { RAILWAY_ENVIRONMENT: envName, RAILWAY_ENVIRONMENT_ID: s.env_id })
  delete o.RAILWAY_PUBLIC_URL; if (c.domains[0]) o.RAILWAY_STATIC_URL = c.domains[0]
  if (!c.vars.PORT && (c.source.type !== 'image' || c.port)) o.PORT = String(c.port ?? 3000)
  return o
}

export class Resolver {
  #services: Service[]; #env: Env; #project: string
  constructor(services: Service[], env: Env, projectName: string) { this.#services = services; this.#env = env; this.#project = projectName }
  #value(s: Service, name: string, seen: string[]): string {
    const id = `${s.id}.${name}`
    if (seen.includes(id)) bad(`Referencia circular entre variables: ${s.name}.${name}`)
    const raw = s.config.vars[name]
    if (raw === undefined) return providedVars(s, this.#project, this.#env.name)[name] ?? ''
    return this.text(s, raw, [...seen, id])
  }
  text(s: Service, raw: string, seen: string[] = []): string {
    return raw.replace(REF, (_m, svc: string | undefined, name: string) => {
      if (svc === 'shared') return this.#env.shared[name] ?? ''
      const target = svc ? this.#services.find(x => x.name === svc) : s
      if (!target) return bad(`Una variable hace referencia a un servicio que no existe: ${svc}`)
      return this.#value(target, name, seen)
    })
  }
  vars(s: Service): Record<string, string> {
    const o = providedVars(s, this.#project, this.#env.name)
    for (const k of Object.keys(s.config.vars)) o[k] = this.#value(s, k, [])
    return o
  }
}
export function references(s: Service, services: Service[]): string[] {
  const names = new Set<string>()
  for (const v of [...Object.values(s.config.vars), ...s.config.args, ...s.config.files.map(f => f.content)]) for (const m of v.matchAll(REF)) if (m[1] && m[1] !== 'shared') names.add(m[1])
  return services.filter(x => x.id !== s.id && names.has(x.name)).map(x => x.id)
}
export const renameRefs = (text: string, from: string, to: string) =>
  text.replace(REF, (m, svc, name) => svc === from ? `\${{${to}.${name}}}` : m)

/** Orden de deploy: primero de lo que cada servicio depende. Tolera ciclos. */
export function deployOrder(ids: string[], deps: (id: string) => string[]): string[] {
  const out: string[] = [], seen = new Set<string>()
  const visit = (id: string) => { if (seen.has(id)) return; seen.add(id); deps(id).forEach(visit); if (ids.includes(id)) out.push(id) }
  ids.forEach(visit)
  return out
}

export function diff(s: Service): Change[] {
  if (!s.deployed) return [{ service: s.id, name: s.name, field: 'Service', type: 'new' }]
  const out: Change[] = [], a: any = s.deployed, b: any = s.config
  for (const k of Object.keys(b)) {
    if (k === 'vars') {
      for (const n of new Set([...Object.keys(a.vars), ...Object.keys(b.vars)])) if (a.vars[n] !== b.vars[n]) out.push({ service: s.id, name: s.name, field: `Variable ${n}`, type: 'edit' })
    } else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push({ service: s.id, name: s.name, field: k, type: 'edit' })
  }
  return out
}
/** Campos que no obligan a reconstruir la imagen. */
const RUNTIME_ONLY = new Set(['port', 'domains', 'tcp', 'volumes', 'args', 'start', 'preDeploy', 'watch', 'replicas', 'cpu', 'memMb', 'cron', 'healthPath', 'healthTimeout', 'restart', 'autoDeploy', 'waitCi', 'files', 'sleep'])
export const needsBuild = (a: Config, b: Config) => (Object.keys(b) as (keyof Config)[]).some(k => !RUNTIME_ONLY.has(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]))

/* ---------- Cron (5 campos, UTC) ---------- */
export function parseCron(expr: string): Set<number>[] {
  const f = expr.trim().split(/\s+/), lim = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
  if (f.length !== 5) bad('Cron necesita 5 campos, por ejemplo */15 * * * *')
  return f.map((part, i) => {
    const [lo, hi] = lim[i], set = new Set<number>()
    for (const p of part.split(',')) {
      const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(p)
      if (!m) return bad(`Campo de cron inválido: ${part}`)
      const step = m[2] ? Number(m[2]) : 1
      const [a, b] = m[1] === '*' ? [lo, hi] : m[1].includes('-') ? m[1].split('-').map(Number) : [Number(m[1]), m[2] ? hi : Number(m[1])]
      if (a < lo || b > hi || a > b || step < 1) bad(`Campo de cron fuera de rango: ${part}`)
      for (let n = a; n <= b; n += step) set.add(i === 4 ? n % 7 : n)
    }
    return set
  })
}
export function cronMatches(expr: string, d: Date): boolean {
  const [mi, h, dom, mo, dow] = parseCron(expr), f = expr.trim().split(/\s+/)
  const day = f[2] !== '*' && f[4] !== '*' ? dom.has(d.getUTCDate()) || dow.has(d.getUTCDay()) : dom.has(d.getUTCDate()) && dow.has(d.getUTCDay())
  return mi.has(d.getUTCMinutes()) && h.has(d.getUTCHours()) && mo.has(d.getUTCMonth() + 1) && day
}

const A = ['adorable', 'brave', 'calm', 'eager', 'gentle', 'happy', 'lively', 'proud', 'quiet', 'shiny', 'swift', 'warm', 'bright', 'cosmic', 'golden']
const B = ['condor', 'mate', 'puma', 'andes', 'pampa', 'ceibo', 'glacier', 'hornero', 'malbec', 'quebracho', 'tango', 'vicuna', 'zonda', 'aconcagua', 'yaguarete']
const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)]
export const randomName = () => `${pick(A)}-${pick(B)}`
export const generatedDomain = (name: string, envName: string, taken: Set<string>) => {
  const base = `${slug(name)}-${slug(envName)}`.slice(0, 55)
  for (let i = 0; ; i++) { const d = `${base}${i ? `-${Math.random().toString(16).slice(2, 6)}` : ''}.${BASE_DOMAIN}`; if (!taken.has(d)) return d }
}
