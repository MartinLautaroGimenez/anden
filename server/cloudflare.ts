/** Crea los registros DNS y las rutas del túnel para los dominios de los servicios. Sólo modifica o borra lo que creó esta instalación. */
import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import * as db from './db.ts'
import { TLS } from './config.ts'
import { edgeName } from './docker.ts'
import { bad, isHostname } from './model.ts'

const API = process.env.CLOUDFLARE_API ?? 'https://api.cloudflare.com/client/v4'
interface Saved { token: string; target: string }
export interface DomainState { domain: string; ok: boolean; text: string }
interface Rec { id: string; type: string; name: string; content: string; comment: string | null; proxied: boolean }
interface Rule { hostname?: string; service: string; [k: string]: unknown }

const saved = (): Saved | null => { const s = db.setting('cloudflare'); return s ? JSON.parse(s) : null }
const mark = () => { let i = db.setting('instance'); if (!i) db.setSetting('instance', i = crypto.randomBytes(6).toString('hex')); return `anden:${i}` }
export function parseTunnel(token: string | undefined): { account: string; id: string } | null {
  try { const o = JSON.parse(Buffer.from(token ?? '', 'base64').toString()); return /^[a-f0-9]{32}$/.test(o.a) && /^[a-f0-9-]{36}$/.test(o.t) ? { account: o.a, id: o.t } : null } catch { return null }
}
const tunnel = () => parseTunnel(process.env.TUNNEL_TOKEN)

async function cf<T = any>(token: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(API + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
  const j: any = await r.json().catch(() => null)
  if (!r.ok || !j?.success) throw new Error(`Cloudflare: ${j?.errors?.[0]?.message ?? `error ${r.status}`}`)
  return j.result
}
async function pages<T>(token: string, path: string, per: number): Promise<T[]> { const out: T[] = []; for (let p = 1; p <= 40; p++) { const l = await cf<T[]>(token, `${path}?per_page=${per}&page=${p}`); out.push(...l); if (l.length < per) break } return out }

const wanted = () => [...new Set([process.env.PANEL_DOMAIN ?? '', ...db.allServices().flatMap(s => s.deployed?.domains ?? [])])].filter(d => d && isHostname(d) && !d.endsWith('.localhost')).sort()
const wild = (d: string) => `*.${d.split('.').slice(1).join('.')}`
const covers = (r: Rule, d: string) => !r.hostname || r.hostname === d || r.hostname === wild(d) || r.hostname === '*'

let state: { domains: DomainState[]; error: string | null; at: number } = { domains: [], error: null, at: 0 }, last = '', chain: Promise<unknown> = Promise.resolve()
export const sync = (): Promise<void> => { const p = chain.then(run); chain = p.catch(() => {}); return p }
async function run() {
  const c = saved(); if (!c) { state = { domains: [], error: null, at: 0 }; return }
  const list = wanted(), t = tunnel(), me = mark(), target = t ? `${t.id}.cfargotunnel.com` : c.target, type = t ? 'CNAME' : /^[\d.]+$/.test(target) ? 'A' : target.includes(':') ? 'AAAA' : 'CNAME', out: DomainState[] = []
  try {
    if (!target) throw new Error('Indicá la dirección pública de este servidor')
    if (t) await ingress(c.token, t, list)
    for (const z of await pages<{ id: string; name: string }>(c.token, '/zones', 50)) {
      const mine = list.filter(d => d === z.name || d.endsWith(`.${z.name}`)), recs = await pages<Rec>(c.token, `/zones/${z.id}/dns_records`, 1000)
      for (const d of mine) try {
        const at = recs.filter(r => r.name === d && ['A', 'AAAA', 'CNAME'].includes(r.type)), own = at.find(r => r.comment === me), body = { type, name: d, content: target, proxied: TLS !== 'auto', ttl: 1, comment: me }
        if (at.some(r => r !== own && r.content === target)) out.push({ domain: d, ok: true, text: 'Ya apuntaba acá' })
        else if (at.some(r => r !== own)) out.push({ domain: d, ok: false, text: `Apunta a ${at.find(r => r !== own)!.content}. Andén no lo modificó porque no lo creó.` })
        else if (own) { if (own.content !== target || own.type !== type || own.proxied !== body.proxied) await cf(c.token, `/zones/${z.id}/dns_records/${own.id}`, 'PUT', body); out.push({ domain: d, ok: true, text: 'Creado por Andén' }) }
        else if (recs.some(r => r.name === wild(d) && r.content === target)) out.push({ domain: d, ok: true, text: `Cubierto por ${wild(d)}` })
        else { await cf(c.token, `/zones/${z.id}/dns_records`, 'POST', body); out.push({ domain: d, ok: true, text: 'Creado por Andén' }) }
      } catch (e: any) { out.push({ domain: d, ok: false, text: e.message }) }
      for (const r of recs) if (r.comment === me && !list.includes(r.name)) await cf(c.token, `/zones/${z.id}/dns_records/${r.id}`, 'DELETE')
    }
    for (const d of list) if (!out.some(o => o.domain === d)) out.push({ domain: d, ok: false, text: 'Este dominio no está en la cuenta de Cloudflare' })
    state = { domains: out, error: null, at: Date.now() }
  } catch (e: any) { state = { domains: out, error: e.message, at: Date.now() }; throw e }
}
/** La configuración del túnel se reemplaza entera, así que se conserva todo lo que no agregó Andén. */
async function ingress(token: string, t: { account: string; id: string }, list: string[]) {
  const path = `/accounts/${t.account}/cfd_tunnel/${t.id}/configurations`, cur = await cf<{ config: { ingress?: Rule[] } | null; source?: string }>(token, path)
  if (cur.source === 'local') throw new Error('Este túnel se configura desde un archivo del servidor, así que sus rutas no se pueden cambiar desde acá')
  const { rules, hosts } = planIngress(cur.config?.ingress ?? [], list, JSON.parse(db.setting('cloudflare_hosts') ?? '[]'), `http://${edgeName}:80`)
  if (JSON.stringify(rules) !== JSON.stringify(cur.config?.ingress ?? [])) await cf(token, path, 'PUT', { config: { ...cur.config, ingress: rules } })
  db.setSetting('cloudflare_hosts', JSON.stringify(hosts))
}
export function planIngress(cur: Rule[], list: string[], added: string[], service: string): { rules: Rule[]; hosts: string[] } {
  const ours = (r: Rule) => !!r.hostname && added.includes(r.hostname) && r.service === service, keep = cur.filter(r => !ours(r) || list.includes(r.hostname!))
  const end = keep.length && !keep.at(-1)!.hostname ? keep.pop()! : { service: 'http_status:404' }, fresh = list.filter(d => !keep.some(r => covers(r, d)) && !(covers(end, d) && end.service === service))
  // Las rutas exactas van primero: el túnel usa la primera que coincide.
  return { rules: [...fresh.map(hostname => ({ hostname, service })), ...keep, end], hosts: [...new Set([...fresh, ...keep.filter(ours).map(r => r.hostname!)])] }
}
/** Sincroniza cuando cambian los dominios, y una vez por hora por si alguien tocó algo. */
export async function tick() {
  if (!saved()) return
  const now = JSON.stringify(wanted()); if (now === last && Date.now() - state.at < 3600_000) return
  last = now; await sync()
}
export function routes(app: FastifyInstance) {
  app.get('/api/cloudflare', async () => ({ connected: !!saved(), tunnel: !!tunnel(), target: saved()?.target ?? '', ...state }))
  app.put('/api/cloudflare', async r => {
    const b = r.body as any, token = String(b.token ?? '').trim(), target = String(b.target ?? '').trim().toLowerCase()
    if (!token) { db.setSetting('cloudflare', null); await sync(); return { ok: true } }
    if (!/^[\w-]{20,200}$/.test(token)) bad('Eso no parece un token de la API de Cloudflare')
    if (!tunnel() && !/^\d{1,3}(\.\d{1,3}){3}$|^[a-f0-9:]*:[a-f0-9:]+$/.test(target) && !isHostname(target)) bad('Escribí la dirección IP pública o el nombre de host de este servidor')
    const old = db.setting('cloudflare'); db.setSetting('cloudflare', JSON.stringify({ token, target }))
    last = JSON.stringify(wanted())
    await sync().catch(e => { db.setSetting('cloudflare', old); state = { domains: [], error: null, at: 0 }; bad(e.message) }); return { ok: true }
  })
  app.post('/api/cloudflare/sync', async () => { await sync().catch(e => bad(e.message)); return { ok: true } })
}
