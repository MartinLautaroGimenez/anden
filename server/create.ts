import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import { ROOT, TCP_PORTS } from './config.ts'
import * as db from './db.ts'
import { bad, baseConfig, checkSource, generatedDomain, randomName, renameRefs, slug } from './model.ts'
import type { Config, Kind, TemplateView } from './types.ts'

const DEFAULT_FN = `// index.tsx (Bun runtime)
import { Hono } from "hono@4";
import { cors } from "hono/cors";

const app = new Hono();

app.use("/*", cors());
app.get("/", (c) => c.text("Hello world!"));
app.get("/api/health", (c) => c.json({ status: "ok" }));

Bun.serve({
  port: import.meta.env.PORT ?? 3000,
  fetch: app.fetch,
});
`
interface TplService { use?: string; name: string; kind?: Kind; icon?: string; image: string; port?: number; domain?: boolean; args?: string[]; volumes?: Config['volumes']; vars?: Record<string, string>; healthPath?: string; healthTimeout?: number }
interface Tpl { id: string; name: string; description: string; icon: string; category: string; services: TplService[] }

const ORDER = ['postgres', 'mysql', 'n8n', 'mongo', 'redis']
export function templates(): Tpl[] {
  const dir = path.join(ROOT, 'templates'), rank = (id: string) => { const i = ORDER.indexOf(id); return i < 0 ? 99 : i }
  return fs.readdirSync(dir).filter(f => f.endsWith('.yaml')).map(f => ({ id: f.slice(0, -5), ...YAML.parse(fs.readFileSync(path.join(dir, f), 'utf8')) })).sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name))
}
export const templateViews = (): TemplateView[] => templates().map(t => ({ id: t.id, name: t.name, description: t.description, icon: t.icon, category: t.category, services: t.services.length }))

const secret = (n: number) => crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, 'x').slice(0, n)
export const takenDomains = (except?: string) => new Set(db.allServices().filter(s => s.id !== except).flatMap(s => [...s.config.domains, ...(s.deployed?.domains ?? [])]))
export function freeTcpPort(): number {
  const used = new Set(db.allServices().flatMap(s => [s.config.tcp?.hostPort, s.deployed?.tcp?.hostPort]))
  for (let i = 0; i < 2000; i++) { const p = crypto.randomInt(TCP_PORTS[0], TCP_PORTS[1] + 1); if (!used.has(p)) return p }
  return bad('No TCP ports left')
}
export function checkName(envId: string, name: unknown, except?: string): string {
  if (typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u.test(name.trim())) bad('Use letters, numbers, spaces, hyphens or underscores (up to 40 characters)')
  const n = (name as string).trim()
  if (db.services(envId).some(s => s.id !== except && slug(s.name) === slug(n))) bad(`There is already a service called ${n}`)
  return n
}
function freeName(envId: string, base: string): string {
  const used = new Set(db.services(envId).map(s => slug(s.name)))
  for (let i = 0; ; i++) { const n = i ? `${base}-${secret(4)}` : base; if (!used.has(slug(n))) return n }
}
/** Primer lugar libre de la grilla del lienzo. */
function place(envId: string): { x: number; y: number } {
  const s = db.services(envId)
  for (let i = 0; ; i++) { const x = (i % 3) * 340, y = Math.floor(i / 3) * 260; if (!s.some(o => Math.abs(o.x - x) < 300 && Math.abs(o.y - y) < 220)) return { x, y } }
}

export function createFrom(envId: string, b: any): string[] {
  const e = db.env(envId) ?? bad('Environment not found')
  const add = (name: string, kind: Kind, icon: string, config: Config) => {
    const n = freeName(envId, name)
    return db.insertService({ env_id: envId, name: n, kind, icon, ...place(envId), config })
  }
  const domain = (n: string) => [generatedDomain(n, e.name, takenDomains())]
  switch (b.type) {
    case 'repo': {
      const source = checkSource({ type: 'repo', repo: b.repo, branch: b.branch ?? '' }) as Config['source'] & { type: 'repo' }
      const name = source.repo.split('/').pop()!.replace(/\.git$/, '').replace(/[^\w-]+/g, '-').replace(/^[-_]+/, '').slice(0, 36) || 'app'
      return [add(name, 'repo', 'github', baseConfig(source, b.website ? { builder: 'static', domains: domain(name) } : {}))]
    }
    case 'upload': return [add('website', 'repo', 'upload', baseConfig({ type: 'upload' }, { builder: 'static', domains: domain('website') }))]
    case 'image': {
      const source = checkSource({ type: 'image', image: b.image }) as Config['source'] & { type: 'image' }
      return [add(source.image.split('@')[0].split('/').pop()!.split(':')[0].replace(/[^\w-]+/g, '-').slice(0, 36) || 'app', 'image', 'docker', baseConfig(source))]
    }
    case 'function': return [add('function-bun', 'function', 'function', baseConfig(checkSource({ type: 'function', code: b.code || DEFAULT_FN }), { domains: domain('function-bun') }))]
    case 'sandbox': return [add('sandbox', 'sandbox', 'sandbox', baseConfig({ type: 'image', image: 'ubuntu:24.04' }, { volumes: [{ name: 'sandbox-home', mount: '/root' }] }))]
    case 'bucket': {
      const name = randomName(), bucket = `${name}-${secret(6).toLowerCase()}`
      return [add(name, 'bucket', 'bucket', baseConfig({ type: 'image', image: 'chrislusf/seaweedfs:latest' }, {
        port: 8333, domains: domain(name), volumes: [{ name: 'bucket-volume', mount: '/data' }],
        args: ['server', '-dir=/data', '-s3', '-ip.bind=0.0.0.0', '-master.volumeSizeLimitMB=1024', '-volume.max=0', '-s3.allowedOrigins=${{CORS_ORIGINS}}'],
        vars: {
          BUCKET: bucket, CORS_ORIGINS: '*', AWS_ACCESS_KEY_ID: secret(20), AWS_SECRET_ACCESS_KEY: secret(40), AWS_REGION: 'us-east-1',
          ENDPOINT: 'http://${{ANDEN_PRIVATE_DOMAIN}}:8333', PUBLIC_ENDPOINT: '${{ANDEN_PUBLIC_URL}}',
        },
      }))]
    }
    case 'empty': return []
    case 'template': {
      const all = templates(), t = all.find(x => x.id === b.id) ?? bad('Template not found')
      const list = t.services.flatMap(s => s.use ? all.find(x => x.id === s.use)?.services ?? bad(`Template ${s.use} not found`) : [s])
      return db.tx(() => {
        const names = new Map<string, string>(), out: string[] = []
        for (const s of list) {
          const id = add(s.name, s.kind ?? 'image', s.icon ?? 'docker', baseConfig(checkSource({ type: 'image', image: s.image })))
          const svc = db.service(id)!
          names.set(s.name, svc.name)
          const fill = (v: unknown) => { let r = String(v).replace(/\$\{\{\s*secret\((\d+)\)\s*\}\}/g, (_, n) => secret(Math.min(128, Number(n)))); for (const [a, z] of names) r = renameRefs(r, a, z); return r }
          db.saveConfig(id, {
            ...svc.config, port: s.port ?? null, args: (s.args ?? []).map(fill), volumes: s.volumes ?? [], healthPath: s.healthPath ?? '', healthTimeout: s.healthTimeout ?? 120,
            domains: s.domain ? domain(svc.name) : [], vars: Object.fromEntries(Object.entries(s.vars ?? {}).map(([k, v]) => [k, fill(v)])),
          })
          out.push(id)
        }
        return out
      })
    }
    default: return bad('Unknown service type')
  }
}
