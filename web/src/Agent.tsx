import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowUp, Check, LoaderCircle, Sparkles, Square, SquarePen, X } from 'lucide-react'
import { go, usePoll, ws } from './api.ts'
import { Btn } from './ui.tsx'

type Part = { k: 'user'; text: string } | { k: 'text'; text: string } | { k: 'error'; text: string } | { k: 'tool'; id: string; name: string; state: 'run' | 'ok' | 'bad'; ask?: string }
const LABEL: Record<string, string> = { list_projects: 'Looking at your projects', get_environment: 'Looking at the environment', get_service: 'Reading the service settings', get_logs: 'Reading logs', get_metrics: 'Reading metrics', list_templates: 'Looking at templates', create_project: 'Creating a project', create_service: 'Preparing a service', update_service: 'Changing settings', add_domain: 'Adding a domain', deploy: 'Deploying', wait_for_deploy: 'Waiting for the deploy', restart: 'Restarting', rollback: 'Rolling back' }

/** Formato básico: bloques de código, títulos, listas, negrita y código en línea. Nunca inserta HTML. */
const inline = (t: string): ReactNode[] => t.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((x, i) => x.startsWith('`') && x.length > 2 ? <code key={i}>{x.slice(1, -1)}</code> : x.startsWith('**') && x.length > 4 ? <b key={i}>{x.slice(2, -2)}</b> : x)
export function Md({ text }: { text: string }) {
  return <>{text.split(/(```[\s\S]*?(?:```|$))/).map((b, i) => b.startsWith('```') ? <pre key={i}>{b.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')}</pre> : b.split(/\n{2,}/).filter(p => p.trim()).map((p, j) => {
    const lines = p.trim().split('\n'), out: ReactNode[] = []
    lines.forEach((l, n) => { const li = /^\s*(?:[-*]|(\d+)\.)\s+(.*)/.exec(l), h = /^#{1,4}\s+(.*)/.exec(l); out.push(li ? <div className="li" key={n}><span>{li[1] ? `${li[1]}.` : '•'}</span><div>{inline(li[2])}</div></div> : h ? <b className="h" key={n}>{inline(h[1])}</b> : <span key={n}>{n > 0 && <br />}{inline(l)}</span>) })
    return <div className="p" key={`${i}-${j}`}>{out}</div>
  }))}</>
}

export function Agent({ asked, onAsked, env, service, onClose, changed }: { asked: string | null; onAsked: () => void; env?: string; service?: string; onClose: () => void; changed: () => void }) {
  const { data: cfg } = usePoll<{ ready: boolean }>('/agent'), [parts, setParts] = useState<Part[]>([]), [busy, setBusy] = useState(false), [text, setText] = useState(''), sock = useRef<WebSocket | null>(null), end = useRef<HTMLDivElement>(null), box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => () => sock.current?.close(), [])
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [parts])
  const error = (t: string) => setParts(p => [...p, { k: 'error', text: t }])
  function connect(): Promise<WebSocket> {
    if (sock.current?.readyState === 1) return Promise.resolve(sock.current)
    return new Promise((ok, no) => {
      const s = ws('/agent'); s.onopen = () => { sock.current = s; ok(s) }; s.onerror = () => no(new Error('Could not connect to the panel'))
      s.onclose = () => { if (sock.current !== s) return; sock.current = null; setBusy(false); setParts(p => p.length ? [...p.map(x => x.k === 'tool' && x.state === 'run' ? { ...x, state: 'bad' as const, ask: undefined } : x), { k: 'error', text: 'The connection was lost. The next message starts a new conversation.' }] : p) }
      s.onmessage = e => {
        const m = JSON.parse(e.data)
        if (m.t === 'text') setParts(p => { const l = p.at(-1); return l?.k === 'text' ? [...p.slice(0, -1), { ...l, text: l.text + m.d }] : [...p, { k: 'text', text: m.d }] })
        else if (m.t === 'tool') setParts(p => [...p, { k: 'tool', id: m.id, name: m.name, state: 'run' }])
        else if (m.t === 'ask') setParts(p => p.map(x => x.k === 'tool' && x.id === m.id ? { ...x, ask: m.text } : x))
        else if (m.t === 'result') { setParts(p => p.map(x => x.k === 'tool' && x.id === m.id ? { ...x, state: m.ok ? 'ok' : 'bad', ask: undefined } : x)); changed() }
        else if (m.t === 'reset') setParts(p => { const i = p.findLastIndex(x => x.k === 'user' || (x.k === 'tool' && x.state !== 'run')); return p.slice(0, i + 1) })
        else if (m.t === 'end') { setBusy(false); setParts(p => p.map(x => x.k === 'tool' && x.state === 'run' ? { ...x, state: 'bad' as const, ask: undefined } : x)); if (m.error) error(m.error); changed(); box.current?.focus() }
      }
    })
  }
  const send = async (t: string) => { if (!t.trim() || busy) return; setBusy(true); setText(''); setParts(p => [...p, { k: 'user', text: t }]); try { (await connect()).send(JSON.stringify({ text: t, env, service })) } catch (e) { setBusy(false); error((e as Error).message) } }
  // Una pregunta que llega con otra en curso queda escrita para mandarla después.
  useEffect(() => { if (!asked || !cfg) return; onAsked(); if (busy || !cfg.ready) setText(asked); else void send(asked) }, [asked, cfg])
  const answer = (id: string, ok: boolean) => { sock.current?.send(JSON.stringify({ answer: id, ok })); setParts(p => p.map(x => x.k === 'tool' && x.id === id ? { ...x, ask: undefined } : x)) }
  const fresh = () => { const s = sock.current; sock.current = null; s?.close(); setParts([]); setBusy(false) }
  const tips = service ? ['Is this service working well?', 'Why did the last deploy fail?'] : env ? ['Is everything working?', 'Add a Postgres database and connect it to my app'] : ['Create a project with n8n', 'Which of my services have problems?']
  return <aside className="agent" aria-label="Claude"><header><Sparkles size={17} className="c-purple" /><b>Claude</b><span className="right" />{!!parts.length && <Btn kind="icon" aria-label="New conversation" title="New conversation" onClick={fresh}><SquarePen size={16} /></Btn>}<Btn kind="icon" aria-label="Close Claude" onClick={onClose}><X size={18} /></Btn></header>
    <div className="talk" aria-live="polite">{cfg && !cfg.ready ? <div className="empty"><p>Connect Claude</p><span className="dim">Claude can create services, read logs and explain failures. It needs an Anthropic API key; usage is billed to your Anthropic account.</span><Btn kind="primary" onClick={() => go('/settings')}>Open Server settings</Btn></div>
      : !parts.length ? <div className="tips"><p>What do you want to do?</p><span className="dim">Claude prepares the changes and asks before deploying. It cannot delete anything.</span>{tips.map(t => <button type="button" key={t} onClick={() => void send(t)}>{t}</button>)}</div>
        : parts.map((x, i) => x.k === 'user' ? <div className="me" key={i}>{x.text}</div> : x.k === 'text' ? <div className="md" key={i}><Md text={x.text} /></div> : x.k === 'error' ? <p className="danger-text" role="alert" key={i}>{x.text}</p> : x.ask ? <div className="ask" key={i}><b>{x.ask}?</b><div className="btns"><Btn onClick={() => answer(x.id, false)}>No</Btn><Btn kind="primary" onClick={() => answer(x.id, true)}>Allow</Btn></div></div> : <div className="step" key={i}>{x.state === 'run' ? <LoaderCircle size={14} className="spin" /> : x.state === 'ok' ? <Check size={14} className="c-green" /> : <X size={14} className="c-red" />}{LABEL[x.name] ?? x.name}</div>)}
      {busy && !['tool'].includes(parts.at(-1)?.k ?? '') && parts.at(-1)?.k !== 'text' && <div className="step"><LoaderCircle size={14} className="spin" />Thinking…</div>}<div ref={end} /></div>
    <form onSubmit={e => { e.preventDefault(); void send(text) }}><textarea ref={box} aria-label="Message to Claude" placeholder="Ask Claude…" rows={2} disabled={!cfg?.ready} value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(text) } }} />{busy ? <button type="button" aria-label="Stop" onClick={() => sock.current?.send(JSON.stringify({ stop: true }))}><Square size={13} fill="currentColor" /></button> : <button type="submit" aria-label="Send" disabled={!text.trim() || !cfg?.ready}><ArrowUp size={17} /></button>}</form></aside>
}
