import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { EnvView } from '../../server/types.ts'

/** Abre el panel de Claude con una pregunta ya escrita. */
export const askClaude = (text: string) => dispatchEvent(new CustomEvent('ask-claude', { detail: text }))
export async function api<T = any>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const r = await fetch(`/api${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const j = await r.json().catch(() => ({ error: `Error ${r.status}` }))
  if (!r.ok) { if (r.status === 401 && path !== '/login') window.dispatchEvent(new Event('signed-out')); throw Object.assign(new Error(j.error ?? `Error ${r.status}`), { needCode: !!j.needCode }) }
  return j
}
/* Avisos */
export interface Toast { id: number; text: string; bad: boolean }
let toasts: Toast[] = []; const subs = new Set<() => void>(); let seq = 0
const emit = () => subs.forEach(f => f())
export const toast = (text: string, bad = false) => { const t = { id: ++seq, text, bad }; toasts = [...toasts, t].slice(-4); emit(); setTimeout(() => { toasts = toasts.filter(x => x !== t); emit() }, bad ? 7000 : 3000) }
export const useToasts = () => useSyncExternalStore(f => { subs.add(f); return () => { subs.delete(f) } }, () => toasts)
/** Ejecuta una acción mostrando el error si falla. */
export async function act<T>(fn: () => Promise<T>, ok?: string): Promise<T | undefined> { try { const r = await fn(); if (ok) toast(ok); return r } catch (e) { toast((e as Error).message, true) } }

/* Deshacer y rehacer: cada paso guarda cómo volver. Se vacía al cambiar de entorno. */
interface Step { undo: () => Promise<unknown>; redo: () => Promise<unknown> }
let hist: { back: Step[]; fwd: Step[] } = { back: [], fwd: [] }, moving = false; const hsubs = new Set<() => void>()
const setHist = (h: typeof hist) => { hist = h; hsubs.forEach(f => f()) }
export const record = (s: Step) => setHist({ back: [...hist.back, s].slice(-60), fwd: [] })
export const clearHistory = () => setHist({ back: [], fwd: [] })
export const useHistory = () => useSyncExternalStore(f => { hsubs.add(f); return () => { hsubs.delete(f) } }, () => hist)
export async function travel(dir: 'undo' | 'redo', reload: () => Promise<void>) {
  const s = (dir === 'undo' ? hist.back : hist.fwd).at(-1); if (!s || moving) return
  moving = true
  if (await act(async () => { await s[dir](); return true })) setHist(dir === 'undo' ? { back: hist.back.slice(0, -1), fwd: [...hist.fwd, s] } : { back: [...hist.back, s], fwd: hist.fwd.slice(0, -1) })
  moving = false; await reload()
}

/* Rutas */
export const go = (p: string, replace = false) => { if (p === location.pathname) return; history[replace ? 'replaceState' : 'pushState'](null, '', p); window.dispatchEvent(new Event('popstate')) }
export const usePath = () => useSyncExternalStore(f => { window.addEventListener('popstate', f); return () => window.removeEventListener('popstate', f) }, () => location.pathname)

/** Consulta con refresco periódico; conserva la referencia si nada cambió. */
export function usePoll<T>(path: string | null, ms = 0): { data: T | null; error: string; reload: () => Promise<void> } {
  const [s, set] = useState<{ path: string | null; raw: string; data: T | null; error: string }>({ path: null, raw: '', data: null, error: '' })
  const cur = useRef(path); cur.current = path
  const reload = useCallback(async () => {
    if (!path) return
    try { const d = await api<T>(path), raw = JSON.stringify(d); if (cur.current === path) set(o => o.path === path && o.raw === raw && !o.error ? o : { path, raw, data: d, error: '' }) }
    catch (e) { if (cur.current === path) set(o => ({ path, raw: '', data: o.path === path ? o.data : null, error: (e as Error).message })) }
  }, [path])
  useEffect(() => { void reload(); if (!ms) return; const t = setInterval(() => { if (!document.hidden) void reload() }, ms); return () => clearInterval(t) }, [reload, ms])
  return { data: s.path === path ? s.data : null, error: s.path === path ? s.error : '', reload }
}
export interface ServerInfo { cpus: number; memMb: number; baseDomain: string; scheme: string; port: string; tcpHost: string; prefix: string; github: string | null; githubApp: string | null; webhookSecret: string; webhookUrl: string }
export interface Ctx { env: EnvView; reload: () => Promise<void>; server: ServerInfo }
export const ws = (p: string) => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${p}`)
export const ago = (t: number) => { const s = Math.max(0, (Date.now() - t) / 1000); for (const [n, u] of [[86400, 'día'], [3600, 'hora'], [60, 'minuto']] as const) if (s >= n) { const x = Math.floor(s / n); return `hace ${x} ${u}${x > 1 ? 's' : ''}` } return 'recién' }
export const bytes = (n: number, d = 1) => { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1000 && i < 4) { n /= 1000; i++ } return `${n >= 100 || !i ? Math.round(n) : +n.toFixed(d)} ${u[i]}` }
export const copy = (t: string) => act(() => navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject(new Error('Para copiar hace falta HTTPS')), 'Copiado')
/** Abre una consola del servicio desde la terminal del servidor. */
export const shellCommand = (prefix: string, id: string) => `docker exec -it $(docker ps -q -f label=${prefix}.service=${id} | head -n1) sh`
export type { ServiceView, EnvView, TemplateView, MetricPoint, Deployment, Config } from '../../server/types.ts'
