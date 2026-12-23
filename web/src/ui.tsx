import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Boxes, Box, Braces, Check, ChevronDown, Copy, MoreVertical, Upload, X } from 'lucide-react'
import { siDirectus, siDocker, siEclipsemosquitto, siGhost, siGithub, siHomeassistant, siRailway, siSupabase, siGrafana, siMetabase, siMongodb, siMysql, siN8n, siNodered, siPostgresql, siRedis, siUptimekuma, siWordpress, type SimpleIcon } from 'simple-icons'
import { copy } from './api.ts'

const BRAND: Record<string, [SimpleIcon, string]> = {
  github: [siGithub, '#fff'], docker: [siDocker, '#c9c7d3'], postgres: [siPostgresql, '#6ba3d6'], redis: [siRedis, '#ff4438'], mysql: [siMysql, '#4d9fc0'], mongo: [siMongodb, '#4faa41'],
  n8n: [siN8n, '#ea4b71'], wordpress: [siWordpress, '#5aa7cf'], uptimekuma: [siUptimekuma, '#5cdd8b'], metabase: [siMetabase, '#509ee3'], grafana: [siGrafana, '#f46800'], nodered: [siNodered, '#c0403f'],
  supabase: [siSupabase, '#3fcf8e'], ghost: [siGhost, '#e8e6f0'], directus: [siDirectus, '#a78bff'], mosquitto: [siEclipsemosquitto, '#5b8fd9'], homeassistant: [siHomeassistant, '#41bdf5'], railway: [siRailway, '#fff'],
}
/** Tamaño en rem; `px` es para lo que vive en el lienzo, que ya tiene su propio zoom. */
const rem = (n: number) => `${n / 16}rem`
type Size = number | string
export const FnIcon = ({ size = rem(20) }: { size?: Size }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden><rect x="3" y="3" width="18" height="18" rx="2.5" /><path d="M15 7.5c-2-.6-3 .4-3.2 2L11 15c-.2 1.500-1 2-2.500 1.600M9 11.500h5" /></svg>
export const BucketIcon = ({ size = rem(20) }: { size?: Size }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M7 10V7a5 5 0 0 1 10 0v3M5 10h14M6.500 10l1 9.500a1.500 1.500 0 0 0 1.500 1.500h6a1.500 1.500 0 0 0 1.500-1.500l1-9.500" /></svg>
export function Icon({ name, size: n = 22, mono, px }: { name: string; size?: number; mono?: boolean; px?: boolean }) {
  const size: Size = px ? n : rem(n)
  const b = BRAND[name]
  if (b) return <svg width={size} height={size} viewBox="0 0 24 24" fill={mono ? 'currentColor' : b[1]} aria-hidden><path d={b[0].path} /></svg>
  if (name === 'function') return <FnIcon size={size} />
  if (name === 'bucket') return <BucketIcon size={size} />
  if (name === 'sandbox') return <Box size={size} strokeWidth={1.7} />
  if (name === 'upload') return <Upload size={size} strokeWidth={1.7} />
  return <Boxes size={size} strokeWidth={1.7} />
}
export const Logo = ({ size = 30 }: { size?: number }) => <svg width={rem(size)} height={rem(size)} viewBox="0 0 32 32" aria-label="Andén"><circle cx="16" cy="16" r="16" fill="#fff" /><path d="M5.500 20.500 13 9.500l4 6 3-4 6.500 9M7.500 24.500h17" fill="none" stroke="#13111c" strokeWidth="2.300" strokeLinecap="round" strokeLinejoin="round" /></svg>
export const Avatar = ({ name, size = 28 }: { name: string; size?: number }) => <span className="avatar" style={{ width: rem(size), height: rem(size), fontSize: rem(size * 0.42) }}>{name.slice(0, 1).toUpperCase()}</span>

export const Btn = ({ kind = 'ghost', children, ...p }: { kind?: 'primary' | 'ghost' | 'danger' | 'accent' | 'icon' } & React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...p} className={`btn ${kind} ${p.className ?? ''}`}>{children}</button>
export const Toggle = ({ on, label, onChange }: { on: boolean; label: string; onChange: (v: boolean) => void }) => <button type="button" role="switch" aria-checked={on} className="toggle" onClick={() => onChange(!on)}><i />{label}</button>
export const CopyBtn = ({ text }: { text: string }) => { const [ok, set] = useState(false); return <Btn kind="icon" aria-label="Copiar" title="Copiar" onClick={async () => { await copy(text); set(true); setTimeout(() => set(false), 1200) }}>{ok ? <Check size=".9375rem" /> : <Copy size=".9375rem" />}</Btn> }

/** Guarda al salir del campo o con Enter; Escape descarta. */
export function Field({ value, onSave, multi, number, ...p }: { value: string; onSave: (v: string) => void; multi?: boolean; number?: boolean; placeholder?: string; 'aria-label': string; disabled?: boolean; min?: number; max?: number; list?: string }) {
  const [v, set] = useState(value), skip = useRef(false)
  useEffect(() => set(value), [value])
  const blur = () => { if (skip.current) { skip.current = false; return } if (v !== value) onSave(v) }
  const key = (e: React.KeyboardEvent<any>) => { if (e.key === 'Enter' && (!multi || e.ctrlKey || e.metaKey)) e.currentTarget.blur(); if (e.key === 'Escape') { e.stopPropagation(); skip.current = true; set(value); e.currentTarget.blur() } }
  return multi ? <textarea {...p} className="input mono" rows={3} value={v} onChange={e => set(e.target.value)} onBlur={blur} onKeyDown={key} /> : <input {...p} className="input" type={number ? 'number' : 'text'} spellCheck={false} value={v} onChange={e => set(e.target.value)} onBlur={blur} onKeyDown={key} />
}
export function Menu({ trigger, children, label, align = 'right' }: { trigger?: ReactNode; children: ReactNode; label: string; align?: 'left' | 'right' }) {
  const [open, set] = useState(false), ref = useRef<HTMLDivElement>(null)
  useEffect(() => { if (!open) return; const f = (e: Event) => { if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) { if (e instanceof KeyboardEvent) e.stopPropagation(); set(false) } }; document.addEventListener('mousedown', f); document.addEventListener('keydown', f, true); return () => { document.removeEventListener('mousedown', f); document.removeEventListener('keydown', f, true) } }, [open])
  return <div className="menu-wrap" ref={ref}><button type="button" className={trigger ? 'menu-trigger' : 'btn icon'} aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => set(!open)}>{trigger ? <>{trigger}<ChevronDown size=".9375rem" className="dim" /></> : <MoreVertical size="1.0625rem" />}</button>{open && <div className={`menu ${align}`} role="menu" onClick={() => set(false)}>{children}</div>}</div>
}
export const Item = ({ danger, ...p }: { danger?: boolean } & React.ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" role="menuitem" className={danger ? 'danger-text' : ''} {...p} />

export function Modal({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => { ref.current?.showModal() }, [])
  return <dialog ref={ref} className={wide ? 'modal wide' : 'modal'} aria-label={title} onCancel={e => { e.preventDefault(); onClose() }} onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className="modal-in"><header><h2>{title}</h2><Btn kind="icon" aria-label="Cerrar" onClick={onClose}><X size="1.125rem" /></Btn></header>{children}</div></dialog>
}
export function Confirm({ title, text, word, action, busyText = 'Borrando…', onClose, onOk }: { busyText?: string; title: string; text: string; word: string; action: string; onClose: () => void; onOk: () => Promise<unknown> }) {
  const [v, set] = useState(''), [busy, setBusy] = useState(false)
  return <Modal title={title} onClose={onClose}><form onSubmit={async e => { e.preventDefault(); if (v !== word || busy) return; setBusy(true); await onOk(); setBusy(false) }}><p className="dim">{text}</p><label className="lbl">Escribí <b>{word}</b> para confirmar<input className="input" autoFocus value={v} onChange={e => set(e.target.value)} /></label><footer><Btn onClick={onClose}>Cancelar</Btn><Btn kind="danger" type="submit" disabled={v !== word || busy}>{busy ? busyText : action}</Btn></footer></form></Modal>
}
