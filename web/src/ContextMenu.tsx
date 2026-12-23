import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'

export type Entry = null | { icon?: ReactNode; label: string; danger?: boolean; off?: boolean; run?: () => void; sub?: Entry[] }
const list = (el: Element | null) => [...el?.querySelectorAll<HTMLButtonElement>(':scope > button:not(:disabled), :scope > .ctx-sub > button:not(:disabled)') ?? []]
function Items({ items, close }: { items: Entry[]; close: () => void }) {
  const [open, setOpen] = useState(-1)
  return <>{items.map((x, i) => !x ? <hr key={i} /> : x.sub ? <div className="ctx-sub" key={i} onMouseEnter={() => setOpen(i)} onMouseLeave={() => setOpen(-1)}><button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open === i} data-sub onClick={() => setOpen(i)}>{x.icon}<span>{x.label}</span><ChevronRight size=".9375rem" /></button>{open === i && <div className="ctx" role="menu"><Items items={x.sub} close={close} /></div>}</div>
    : <button type="button" role="menuitem" key={i} disabled={x.off} className={x.danger ? 'danger-text' : ''} onMouseEnter={() => setOpen(-1)} onClick={() => { close(); x.run?.() }}>{x.icon}<span>{x.label}</span></button>)}</>
}
/** Menú del clic derecho. Se maneja con el mouse o con las flechas, Enter y Escape. */
export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: Entry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null), [at, setAt] = useState({ left: x, top: y, flip: false })
  useLayoutEffect(() => { const r = ref.current!.getBoundingClientRect(); setAt({ left: Math.max(8, Math.min(x, innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, innerHeight - r.height - 8)), flip: x + r.width * 2 > innerWidth }); ref.current!.focus() }, [x, y])
  useEffect(() => {
    const out = (e: Event) => { if (!ref.current?.contains(e.target as Node)) onClose() }
    const key = (e: KeyboardEvent) => {
      const k = e.key; if (!['Escape', 'ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Tab'].includes(k)) return
      e.preventDefault(); e.stopPropagation()
      const f = document.activeElement as HTMLElement, menu = f?.closest('.ctx') ?? ref.current, l = list(menu), i = l.indexOf(f as HTMLButtonElement)
      if (k === 'Escape' || k === 'Tab') onClose()
      else if (k === 'ArrowRight') { if (f.dataset.sub !== undefined) { f.click(); setTimeout(() => list(f.parentElement!.querySelector('.ctx'))[0]?.focus(), 30) } }
      else if (k === 'ArrowLeft') menu?.parentElement?.closest('.ctx-sub')?.querySelector('button')?.focus()
      else l[(i + (k === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + l.length) % l.length]?.focus()
    }
    document.addEventListener('pointerdown', out, true); document.addEventListener('keydown', key, true); window.addEventListener('blur', onClose); window.addEventListener('resize', onClose)
    return () => { document.removeEventListener('pointerdown', out, true); document.removeEventListener('keydown', key, true); window.removeEventListener('blur', onClose); window.removeEventListener('resize', onClose) }
  }, [onClose])
  return <div ref={ref} className={`ctx ${at.flip ? 'flip' : ''}`} role="menu" tabIndex={-1} style={{ position: 'fixed', left: at.left, top: at.top }} onContextMenu={e => e.preventDefault()}><Items items={items} close={onClose} /></div>
}
