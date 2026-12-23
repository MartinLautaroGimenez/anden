/** Acceso a GitHub: una GitHub App propia (preferida) o un token personal. */
import crypto from 'node:crypto'
import * as db from './db.ts'

const API = process.env.GITHUB_API ?? 'https://api.github.com'
export interface App { id: number; slug: string; pem: string; secret: string; url: string }
export const app = (): App | null => JSON.parse(db.setting('github_app') ?? 'null')
export const connected = () => app() ? `${app()!.slug} (GitHub App)` : db.setting('github_login')

async function call(path: string, token: string | null, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${API}${path}`, { ...init, signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'anden', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers } })
  if (!r.ok) throw Object.assign(new Error(`GitHub: ${r.status} ${((await r.json().catch(() => ({}))) as any).message ?? ''}`), { status: r.status })
  return r.status === 204 ? null : r.json()
}
export function appJwt(a: Pick<App, 'id' | 'pem'>, now = Math.floor(Date.now() / 1000)): string {
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url'), body = `${b({ alg: 'RS256', typ: 'JWT' })}.${b({ iat: now - 60, exp: now + 540, iss: String(a.id) })}`
  return `${body}.${crypto.createSign('RSA-SHA256').update(body).sign(a.pem, 'base64url')}`
}
const cache = new Map<string, { token: string; until: number }>()
async function installation(id: number, a: App): Promise<string> {
  const k = `${a.id}:${id}`, c = cache.get(k); if (c && c.until > Date.now()) return c.token
  const t = await call(`/app/installations/${id}/access_tokens`, appJwt(a), { method: 'POST' })
  cache.set(k, { token: t.token, until: Date.parse(t.expires_at) - 5 * 60_000 }); return t.token
}
const owners = new Map<string, { id: number | null; until: number }>()
/** Token para un repo "dueño/nombre"; si la App no está instalada ahí, usa el token personal. */
export async function tokenFor(repo: string): Promise<string | null> {
  const a = app(), k = repo.toLowerCase()
  if (a) {
    let o = owners.get(k)
    if (!o || o.until < Date.now()) {
      const id = await call(`/repos/${repo}/installation`, appJwt(a)).then(i => i.id as number, e => { if (e.status === 404) return null; throw e })
      owners.set(k, o = { id, until: Date.now() + (id ? 3600_000 : 60_000) })
    }
    if (o.id) return installation(o.id, a)
  }
  return db.setting('github_token')
}
export async function gh(path: string, init: RequestInit = {}): Promise<any> {
  const m = /^\/repos\/([\w.-]+\/[\w.-]+)/.exec(path)
  return call(path, m ? await tokenFor(m[1]) : db.setting('github_token'), init)
}
export const checkToken = (t: string) => call('/user', t)
export async function repos(): Promise<{ name: string; branch: string; private: boolean }[]> {
  const a = app(), pat = db.setting('github_token'), out = new Map<string, any>()
  const pages = async (path: string, token: string, pick: (x: any) => any[]) => { for (let p = 1; p <= 5; p++) { const l = pick(await call(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${p}`, token)); l.forEach(x => out.set(x.full_name, x)); if (l.length < 100) break } }
  if (a) for (const i of await call('/app/installations?per_page=100', appJwt(a))) await pages('/installation/repositories', await installation(i.id, a), x => x.repositories)
  if (pat) await pages('/user/repos?sort=pushed', pat, x => x)
  return [...out.values()].sort((x, y) => String(y.pushed_at).localeCompare(String(x.pushed_at))).map(x => ({ name: x.full_name, branch: x.default_branch, private: x.private }))
}
/** El usuario crea su propia App en GitHub con estos permisos; las claves quedan sólo en este servidor. */
export function manifest(origin: string) {
  const pub = origin.startsWith('https://')
  return {
    name: `Anden ${crypto.randomBytes(3).toString('hex')}`, url: origin, redirect_url: `${origin}/api/github/app/callback`, setup_url: `${origin}/settings`, public: false,
    default_permissions: { contents: 'read', metadata: 'read', checks: 'read', actions: 'read', pull_requests: 'write' },
    ...(pub ? { hook_attributes: { url: `${origin}/webhooks/github`, active: true }, default_events: ['push', 'pull_request'] } : {}),
  }
}
export async function convert(code: string): Promise<App> {
  const r = await call(`/app-manifests/${encodeURIComponent(code)}/conversions`, null, { method: 'POST' })
  const a = { id: r.id, slug: r.slug, pem: r.pem, secret: r.webhook_secret ?? '', url: r.html_url }
  db.setSetting('github_app', JSON.stringify(a)); cache.clear(); owners.clear(); return a
}
export function disconnect() { for (const k of ['github_app', 'github_token', 'github_login']) db.setSetting(k, null); cache.clear(); owners.clear() }
