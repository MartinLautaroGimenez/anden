import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Box, ChevronRight, Database, Globe, Info, Layers, Search, Settings, SquareTerminal, Terminal } from 'lucide-react'
import { act, api, go, usePoll, type ServerInfo, type TemplateView } from './api.ts'
import { BucketIcon, FnIcon, Icon } from './ui.tsx'

type View = 'root' | 'repo' | 'website' | 'website-repo' | 'database' | 'template' | 'image'
interface Row { key: string; icon: ReactNode; label: string; sub?: string; meta?: string; next?: boolean; run: () => void }
const DB = [['postgres', 'PostgreSQL'], ['redis', 'Redis'], ['mongo', 'MongoDB'], ['mysql', 'MySQL']]
const looksRepo = (s: string) => /^https:\/\/\S+\/\S+\/\S+/.test(s) || /^[\w.-]+\/[\w.-]+$/.test(s)

export function Palette({ server, project, onCreate }: { server: ServerInfo; project?: boolean; onCreate: (create: Record<string, unknown>, deploy: boolean) => Promise<unknown> }) {
  const [view, setView] = useState<View>('root'), [q, setQ] = useState(''), [sel, setSel] = useState(0), [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null)
  const repos = usePoll<{ name: string; branch: string; private: boolean }[]>((view === 'repo' || view === 'website-repo') && server.github ? '/github/repos' : null)
  const tpl = usePoll<TemplateView[]>(view === 'template' || view === 'root' ? '/templates' : null)
  const to = (v: View) => { setView(v); setQ(''); setSel(0); input.current?.focus() }
  const back = () => to(view === 'website-repo' ? 'website' : 'root')
  const make = async (c: Record<string, unknown>, deploy: boolean) => { if (busy) return; setBusy(true); await act(() => onCreate(c, deploy)); setBusy(false) }
  const t = q.trim(), low = t.toLowerCase(), website = view === 'website-repo'
  const I = 20, sw = 1.600
  const repoRow = (repo: string, branch = ''): Row => ({ key: 'url', icon: <Icon name="github" size={I} mono />, label: repo, sub: 'Deploy this repository', run: () => make({ type: 'repo', repo, branch, website }, true) })
  let rows: Row[] = []
  if (view === 'root') {
    const all: Row[] = [
      { key: 'repo', icon: <Icon name="github" size={I} mono />, label: 'GitHub Repository', next: true, run: () => to('repo') },
      { key: 'website', icon: <Globe size={I} strokeWidth={sw} />, label: 'Website', next: true, run: () => to('website') },
      { key: 'database', icon: <Database size={I} strokeWidth={sw} />, label: 'Database', next: true, run: () => to('database') },
      { key: 'template', icon: <Layers size={I} strokeWidth={sw} />, label: 'Template', next: true, run: () => to('template') },
      { key: 'image', icon: <Icon name="docker" size={I} mono />, label: 'Docker Image', next: true, run: () => to('image') },
      { key: 'function', icon: <FnIcon size={I} />, label: 'Function', run: () => make({ type: 'function' }, false) },
      { key: 'bucket', icon: <BucketIcon size={I} />, label: 'Bucket', run: () => make({ type: 'bucket' }, false) },
      { key: 'sandbox', icon: <Box size={I} strokeWidth={sw} />, label: 'Sandbox', run: () => make({ type: 'sandbox' }, true) },
      ...(project ? [] : [{ key: 'railway', icon: <Icon name="railway" size={I} mono />, label: 'Import from Railway', run: () => go('/import') }, { key: 'empty', icon: <SquareTerminal size={I} strokeWidth={sw} />, label: 'Empty Project', run: () => make({ type: 'empty' }, false) }]),
    ]
    rows = looksRepo(t) ? [repoRow(t)] : !t ? all : [...all.filter(r => r.label.toLowerCase().includes(low)), ...(tpl.data ?? []).filter(x => `${x.name} ${x.description}`.toLowerCase().includes(low)).map(x => ({ key: `t${x.id}`, icon: <Icon name={x.icon} size={I} />, label: x.name, sub: x.description, run: () => make({ type: 'template', id: x.id }, true) }))]
  } else if (view === 'website') rows = [
    { key: 'gh', icon: <Icon name="github" size={I} mono />, label: 'From GitHub', next: true, run: () => to('website-repo') },
    { key: 'pc', icon: <Terminal size={I} strokeWidth={sw} />, label: 'On your computer', run: () => make({ type: 'upload' }, false) },
  ].filter(r => r.label.toLowerCase().includes(low))
  else if (view === 'repo' || website) {
    const found = (repos.data ?? []).filter(r => r.name.toLowerCase().includes(low))
    rows = [...(looksRepo(t) && !found.some(f => f.name.toLowerCase() === low) ? [repoRow(t)] : []), ...(t ? [] : [{ key: 'cfg', icon: <Settings size={I} strokeWidth={sw} />, label: server.github ? 'Configure GitHub' : 'Connect GitHub', meta: server.github && !repos.data && !repos.error ? 'Refreshing…' : '', run: () => go('/settings') }]), ...found.map(r => ({ ...repoRow(r.name, r.branch), key: r.name, sub: undefined, meta: r.private ? 'Private' : '', next: true }))]
  } else if (view === 'database') rows = DB.filter(d => d[1].toLowerCase().includes(low)).map(([id, n]) => ({ key: id, icon: <Icon name={id} size={I} />, label: n, run: () => make({ type: 'template', id }, true) }))
  else if (view === 'template') rows = (tpl.data ?? []).filter(x => `${x.name} ${x.description} ${x.category}`.toLowerCase().includes(low)).map(x => ({ key: x.id, icon: <Icon name={x.icon} size={24} />, label: x.name, sub: x.description, meta: `${x.category} · ${x.services} service${x.services > 1 ? 's' : ''}`, run: () => make({ type: 'template', id: x.id }, true) }))
  else if (view === 'image' && t) rows = [{ key: 'img', icon: <Icon name="docker" size={I} mono />, label: t, sub: 'Deploy this image', run: () => make({ type: 'image', image: t }, true) }]
  const n = Math.min(sel, Math.max(0, rows.length - 1))
  useEffect(() => { list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' }) }, [n, view])
  const ph = { root: project ? 'What would you like to create?' : 'Search, or paste a repo link', repo: 'Search repositories, or paste a URL…', 'website-repo': 'Search repositories, or paste a URL…', website: "Where is your site's code?", database: 'Choose a database…', template: 'Search templates…', image: 'nginx:alpine' }[view]
  return <div className="palette" aria-busy={busy}>
    <div className="pal-in">{view === 'root' ? <Search size={19} className="dim" /> : <button type="button" aria-label="Back" onClick={back}><ArrowLeft size={19} /></button>}
      <input ref={input} autoFocus aria-label={ph} placeholder={ph} value={q} spellCheck={false} onChange={e => { setQ(e.target.value); setSel(0) }} onKeyDown={e => {
        if (e.key === 'ArrowDown') { e.preventDefault(); setSel((n + 1) % Math.max(1, rows.length)) } else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((n - 1 + rows.length) % Math.max(1, rows.length)) }
        else if (e.key === 'Enter') rows[n]?.run(); else if ((e.key === 'Escape' || (e.key === 'Backspace' && !q)) && view !== 'root') { e.preventDefault(); e.stopPropagation(); back() }
      }} /></div>
    {view === 'image' && <div className="note"><Info size={17} />Enter a Docker image from any public registry</div>}
    {view === 'image' && !t && <div className="examples"><h3>Examples</h3><ul>{['hello-world', 'ghcr.io/username/repo:latest', 'quay.io/username/repo:tag', 'registry.gitlab.com/username/repo:tag', 'mcr.microsoft.com/username/repo:tag'].map(x => <li key={x}>{x}</li>)}</ul></div>}
    <div className="pal-list" role="listbox" aria-label="Options" ref={list}>{rows.map((r, i) => <button type="button" role="option" aria-selected={i === n} key={r.key} disabled={busy} className={view === 'template' ? 'tall' : ''} onMouseMove={() => i !== n && setSel(i)} onClick={r.run}>{r.icon}<span><b>{r.label}</b>{r.sub && <small>{r.sub}</small>}{view === 'template' && <em>{r.meta}</em>}</span>{view !== 'template' && r.meta && <em>{r.meta}</em>}{r.next && <ChevronRight size={18} />}</button>)}
      {!rows.length && view !== 'image' && <p className="dim pad">{(view === 'template' && !tpl.data) ? 'Loading…' : 'No results'}</p>}{repos.error && <p className="danger-text pad">{repos.error}</p>}</div>
  </div>
}
