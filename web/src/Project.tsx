import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Background, BackgroundVariant, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { ChartNoAxesColumn, Grip, HardDrive, Maximize, Minus, Network, Plus, Play, Redo2, Settings, Undo2, X } from 'lucide-react'
import { act, api, clearHistory, go, record, travel, useHistory, usePoll, type Ctx, type EnvView, type ServerInfo, type ServiceView } from './api.ts'
import { Btn, Confirm, Field, Icon, Modal, Toggle } from './ui.tsx'
import { Palette } from './Palette.tsx'
import { Console, Credentials, Data, Deployments, Files, Metrics, MetricsGrid, RangeMenu, VarEditor, Variables, patch } from './Tabs.tsx'
import { Backups } from './Server.tsx'
import { ServiceSettings } from './Settings.tsx'
const Editor = lazy(() => import('./Editor.tsx'))

const ST: Record<string, [string, string]> = { ACTIVE: ['Online', 'ok'], SLEEPING: ['Sleeping', 'nap'], COMPLETED: ['Completed', 'ok'], CRASHED: ['Crashed', 'bad'], FAILED: ['Deploy failed', 'bad'], QUEUED: ['Queued', 'warn'], BUILDING: ['Building', 'warn'], DEPLOYING: ['Deploying', 'warn'], NEW: ['Ready to deploy', ''], REMOVED: ['Offline', ''], SKIPPED: ['Offline', ''] }
type SNode = Node<{ s: ServiceView; dirty: boolean; active: boolean }, 'service'>
function Card({ data: { s, dirty, active } }: NodeProps<SNode>) {
  const [t, c] = ST[s.status] ?? ST.NEW
  return <div className={`card ${active ? 'active' : ''} ${s.isNew ? 'new' : dirty ? 'dirty' : ''}`}><Handle type="target" position={Position.Top} isConnectable={false} /><div className="card-main">{(s.isNew || dirty) && <span className="tag">{s.isNew ? 'New' : 'Edited'}</span>}<header><Icon name={s.icon} size={26} mono={s.icon === 'github'} /><div><b>{s.name}</b>{s.config.domains[0] && <small>{s.config.domains[0]}</small>}</div></header><footer className={c}><span className={`dot ${c}`} />{s.config.cron && s.status === 'ACTIVE' ? 'Scheduled' : t}{s.config.replicas > 1 && <em>{s.config.replicas} replicas</em>}</footer></div>{s.config.volumes.map(v => <div className="vol" key={v.name}><HardDrive size={16} />{v.name}</div>)}<Handle type="source" position={Position.Bottom} isConnectable={false} /></div>
}
type GNode = Node<{ name: string; ids: string[]; rename: (n: string, ids: string[], v: string | null) => void }, 'box'>
const Box = ({ data: d }: NodeProps<GNode>) => <div className="box"><button type="button" className="nodrag" title="Rename group" onClick={() => { const v = prompt('Group name', d.name)?.trim(); if (v && v !== d.name) d.rename(d.name, d.ids, v.slice(0, 60)) }}>{d.name}</button><button type="button" className="nodrag" aria-label={`Ungroup ${d.name}`} title="Ungroup" onClick={() => d.rename(d.name, d.ids, null)}><X size={14} /></button></div>
const types = { service: Card, box: Box }

/** El recuadro de un grupo rodea a sus servicios. */
function boxes(env: EnvView, old: (SNode | GNode)[], rename: (n: string | null, ids: string[], v: string | null) => void): GNode[] {
  return [...new Set(env.services.flatMap(s => s.grp ?? []))].map(name => {
    const m = env.services.filter(s => s.grp === name), h = (s: ServiceView) => old.find(o => o.id === s.id)?.measured?.height ?? 150 + s.config.volumes.length * 45, x = Math.min(...m.map(s => s.x)) - 24, y = Math.min(...m.map(s => s.y)) - 54, id = `box:${name}`, o = old.find(n => n.id === id)
    return { id, type: 'box', zIndex: -1, selectable: false, focusable: false, position: o?.dragging ? o.position : { x, y }, width: Math.max(...m.map(s => s.x)) + 312 - x, height: Math.max(...m.map(s => s.y + h(s))) + 24 - y, data: { name, ids: m.map(s => s.id), rename } }
  })
}
function Canvas({ env, reload, sel, open, onAdd }: Ctx & { sel: string | null; open: (id: string | null) => void; onAdd: () => void }) {
  const flow = useReactFlow(), [nodes, setNodes, onNodes] = useNodesState<SNode | GNode>([]), hist = useHistory(), drag = useRef<{ x: number; y: number; at: Map<string, { x: number; y: number }> } | null>(null)
  const group = useCallback((old: string | null, ids: string[], v: string | null) => act(async () => { const set = async (g: string | null) => { for (const id of ids) await api(`/services/${id}`, 'PATCH', { group: g }) }; await set(v); record({ undo: () => set(old), redo: () => set(v) }); await reload() }), [reload])
  const move = (list: { id: string; x: number; y: number }[]) => act(async () => { const was = list.map(l => { const s = env.services.find(x => x.id === l.id)!; return { id: l.id, x: s.x, y: s.y } }), set = async (l: typeof list) => { for (const { id, x, y } of l) await api(`/services/${id}`, 'PATCH', { x: Math.round(x), y: Math.round(y) }) }; if (!list.some((l, i) => l.x !== was[i].x || l.y !== was[i].y)) return; await set(list); record({ undo: () => set(was), redo: () => set(list) }); await reload() })
  useEffect(() => { const dirty = new Set(env.changes.map(c => c.service)); setNodes(old => [...boxes(env, old, group), ...env.services.map((s): SNode => { const o = old.find(n => n.id === s.id) as SNode | undefined; return { ...o, id: s.id, type: 'service' as const, position: o?.dragging ? o.position : { x: s.x, y: s.y }, data: { s, dirty: dirty.has(s.id), active: sel === s.id }, ariaLabel: s.name } })]) }, [env, sel, group, setNodes])
  const edges = useMemo(() => env.edges.map(e => ({ id: `${e.from}-${e.to}`, source: e.from, target: e.to, type: 'smoothstep', style: { stroke: '#55525f', strokeWidth: 1.5 }, markerEnd: { type: MarkerType.ArrowClosed, color: '#6f6c7a', width: 18, height: 18 } })), [env.edges])
  const n = env.services.length, picked = nodes.filter(x => x.type === 'service' && x.selected).map(x => x.id)
  useEffect(() => { const t = setTimeout(() => void flow.fitView({ maxZoom: 1, padding: 0.25, duration: 200 }), 60); return () => clearTimeout(t) }, [n, env.env.id, flow])
  // Con el panel abierto, el servicio elegido queda centrado en la franja visible del lienzo.
  useEffect(() => {
    const s = env.services.find(x => x.id === sel), W = document.querySelector('.react-flow')?.clientWidth ?? 0, P = document.querySelector('.panel')?.clientWidth ?? 0
    if (!s || W - P < 200) return
    const zoom = Math.min(1, (W - P - 60) / 288), t = setTimeout(() => void flow.setCenter(s.x + 144 + P / 2 / zoom, s.y + 100, { zoom, duration: 250 }), 320)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sel, flow])
  const tidy = () => act(async () => {
    const list: { id: string; x: number; y: number }[] = [], level = new Map<string, number>(), lv = (id: string, seen: string[] = []): number => { if (seen.includes(id)) return 0; if (!level.has(id)) level.set(id, Math.max(0, ...env.edges.filter(e => e.to === id).map(e => lv(e.from, [...seen, id]) + 1))); return level.get(id)! }, col: number[] = []
    for (const s of env.services) { const y = lv(s.id), x = col[y] = (col[y] ?? -1) + 1; list.push({ id: s.id, x: x * 340, y: y * 250 }) }
    await move(list); setTimeout(() => void flow.fitView({ maxZoom: 1, padding: 0.25, duration: 200 }), 60)
  })
  return <><ReactFlow nodes={nodes} edges={edges} nodeTypes={types} onNodesChange={onNodes} onNodeClick={(e, x) => { if (x.type === 'service' && !e.shiftKey) open(x.id) }} onPaneClick={() => open(null)} onNodeDragStart={(_, n) => { drag.current = n.type === 'box' ? { ...n.position, at: new Map(nodes.filter(x => (n as GNode).data.ids.includes(x.id)).map(x => [x.id, x.position])) } : null }}
    onNodeDrag={(_, n) => { const d = drag.current; if (d) setNodes(l => l.map(x => { const p = d.at.get(x.id); return p ? { ...x, position: { x: p.x + n.position.x - d.x, y: p.y + n.position.y - d.y } } : x })) }}
    onNodeDragStop={(_, n, all) => { const d = drag.current; drag.current = null; void move(d ? [...d.at].map(([id, p]) => ({ id, x: p.x + n.position.x - d.x, y: p.y + n.position.y - d.y })) : all.filter(x => x.type === 'service').map(x => ({ id: x.id, x: x.position.x, y: x.position.y }))) }} onKeyDown={e => { if (e.key === 'Enter') { const id = (e.target as HTMLElement).closest('[data-id]')?.getAttribute('data-id'); if (id) open(id) } }} deleteKeyCode={null} minZoom={0.3} maxZoom={1.5} snapToGrid snapGrid={[20, 20]} forceColorMode="dark" proOptions={{ hideAttribution: true }}><Background variant={BackgroundVariant.Dots} gap={30} size={1.6} color="#2f2b40" /></ReactFlow>
    {!n && <div className="canvas-empty"><p>This environment is empty</p><Btn kind="primary" onClick={onAdd}><Plus size={16} />Create a service</Btn></div>}
    {picked.length > 1 && !sel && <div className="sel-bar"><span>{picked.length} selected</span><Btn onClick={() => { const v = prompt('Group name')?.trim(); if (v) void group(null, picked, v.slice(0, 60)) }}>Group</Btn></div>}
    <div className="ctl"><div><button type="button" title="Undo (Ctrl+Z)" aria-label="Undo" disabled={!hist.back.length} onClick={() => void travel('undo', reload)}><Undo2 size={17} /></button><button type="button" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled={!hist.fwd.length} onClick={() => void travel('redo', reload)}><Redo2 size={17} /></button></div><div><button type="button" title="Tidy up" aria-label="Tidy up" onClick={tidy}><Grip size={17} /></button></div><div><button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => void flow.zoomIn()}><Plus size={17} /></button><button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => void flow.zoomOut()}><Minus size={17} /></button><button type="button" title="Fit" aria-label="Fit" onClick={() => void flow.fitView({ maxZoom: 1, padding: 0.25 })}><Maximize size={16} /></button></div></div></>
}

function Code({ s, ...c }: Ctx & { s: ServiceView }) {
  const saved = s.config.source.type === 'function' ? s.config.source.code : '', [code, set] = useState(saved)
  const deploy = () => act(async () => { if (code !== saved) await api(`/services/${s.id}`, 'PATCH', { config: { source: { type: 'function', code } } }); await api(`/services/${s.id}/deploy`, 'POST'); await c.reload() }, 'Deploying')
  return <div className="fn"><Suspense fallback={<p className="dim pad">Loading editor…</p>}><Editor value={code} onChange={set} /></Suspense><footer><Btn disabled={code === saved} onClick={() => void patch(c, s.id, { source: { type: 'function', code } })}>Save</Btn><Btn kind="primary" onClick={deploy}><Play size={15} />Deploy Service</Btn></footer></div>
}
function Panel({ s, tab, setTab, onClose, ...c }: Ctx & { s: ServiceView; tab: string; setTab: (t: string) => void; onClose: () => void }) {
  const tabs = s.kind === 'bucket' ? ['Files', 'Credentials', 'Deployments', 'Backups', 'Variables', 'Metrics', 'Settings'] : s.kind === 'function' ? ['Source', 'Deployments', 'Variables', 'Metrics', 'Console', 'Settings'] : [...(s.kind === 'database' && ['postgres', 'mysql'].includes(s.icon) ? ['Data'] : []), 'Deployments', ...(s.config.volumes.length ? ['Backups'] : []), 'Variables', 'Metrics', 'Console', 'Settings']
  const def = s.kind === 'bucket' && s.isNew ? 'Settings' : s.kind === 'function' && s.isNew ? 'Source' : 'Deployments', t = tabs.includes(tab) ? tab : def, p = { ...c, s }
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]') && !(e.target as HTMLElement).closest('.term,.cm-editor,input,textarea')) onClose() }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [onClose])
  const V = { Backups, Deployments, Variables, Metrics, Console, Data, Files, Credentials, Source: Code }[t]
  return <aside className="panel" aria-label={s.name}><header><Icon name={s.icon} size={34} mono={s.icon === 'github'} /><h1>{s.name}</h1><Btn kind="icon" aria-label="Close panel" onClick={onClose}><X size={20} /></Btn></header><nav className="tabs" role="tablist">{tabs.map(x => <button type="button" role="tab" aria-selected={x === t} key={x} onClick={() => setTab(x)}>{x}</button>)}</nav><div className="scroll" role="tabpanel" key={s.id + t}>{t === 'Settings' ? <ServiceSettings {...p} onClose={onClose} /> : V && <V {...p} />}</div></aside>
}

export interface ProjectInfo { id: string; name: string; envs: { id: string; name: string; pr: object | null }[]; previews: { on: boolean }; services: { name: string; icon: string; status: string }[] }
function ProjectSettings({ p, refresh, ...c }: Ctx & { p: ProjectInfo; refresh: () => Promise<void> }) {
  const [del, setDel] = useState<'project' | 'env' | null>(null)
  return <div className="page"><h1>Project Settings</h1>
    <section className="block"><h2>General</h2><label className="lbl">Project name<Field aria-label="Project name" value={p.name} onSave={v => void act(async () => { await api(`/projects/${p.id}`, 'PATCH', { name: v }); await refresh() }, 'Saved')} /></label></section>
    <section className="block"><h2>Pull request previews</h2><p className="dim">Each open pull request gets its own copy of {p.envs[0].name}, with its own URL and empty databases. It is updated on every push and deleted when the pull request is closed. Pull requests from forks are ignored, because they could read your variables.</p><Toggle on={p.previews.on} label="Create preview environments" onChange={v => { if (v || confirm('This deletes the current preview environments. Continue?')) void act(async () => { await api(`/projects/${p.id}`, 'PATCH', { previews: v }); await refresh() }, 'Saved') }} /></section>
    <section className="block"><h2>Shared Variables · {c.env.env.name}</h2><p className="dim">Use them in any service with <code>{'${{shared.NAME}}'}</code>. Redeploy the services that use them to apply changes.</p><VarEditor vars={c.env.env.shared} onSave={v => act(async () => { await api(`/envs/${c.env.env.id}/shared`, 'PUT', { vars: v }); await c.reload() })} /></section>
    <section className="block"><h2>Danger</h2><div className="btns">{p.envs.length > 1 && <Btn kind="danger" onClick={() => setDel('env')}>Delete environment {c.env.env.name}</Btn>}<Btn kind="danger" onClick={() => setDel('project')}>Delete project</Btn></div></section>
    {del && <Confirm title={del === 'env' ? 'Delete environment' : 'Delete project'} text="All its services, databases and volumes will be permanently deleted." word={del === 'env' ? c.env.env.name : p.name} action="Delete" onClose={() => setDel(null)} onOk={async () => { const r = await act(() => del === 'env' ? api(`/envs/${c.env.env.id}`, 'DELETE', { confirm: c.env.env.name }) : api(`/projects/${p.id}`, 'DELETE', { confirm: p.name }), 'Deleted'); if (r) { await refresh(); go(del === 'env' ? `/project/${p.id}/${p.envs.find(e => e.id !== c.env.env.id)!.id}` : '/') } }} />}
  </div>
}
function Observability({ env, server }: Ctx) { const [r, set] = useState(15); return <div className="page wide"><div className="page-h"><h1>Observability</h1><RangeMenu range={r} set={set} /></div>{env.services.map(s => <MetricsGrid key={s.id} s={s} server={server} range={r} compact />)}{!env.services.length && <p className="dim">No services yet</p>}</div> }

export function Project({ p, envId, view, server, refresh }: { p: ProjectInfo; envId: string; view: string; server: ServerInfo; refresh: () => Promise<void> }) {
  const { data, error, reload } = usePoll<EnvView>(`/envs/${envId}`, 2000), base = `/project/${p.id}/${envId}`, sel = view.startsWith('service/') ? view.split('/')[1] : null, tab = view.split('/')[2] ?? ''
  const [add, setAdd] = useState(false), [details, setDetails] = useState(false)
  const open = useCallback((id: string | null) => go(id ? `${base}/service/${id}` : base), [base])
  const deploy = useCallback(() => act(async () => { await api(`/envs/${envId}/deploy`, 'POST'); setDetails(false); await reload() }, 'Deploying changes'), [envId, reload])
  const changes = data?.changes.length ?? 0
  useEffect(() => clearHistory, [envId])
  useEffect(() => { const f = (e: KeyboardEvent) => { if (!(e.ctrlKey || e.metaKey) || !['z', 'y'].includes(e.key.toLowerCase()) || (e.target as HTMLElement).closest('input,textarea,.term,.cm-editor,dialog')) return; e.preventDefault(); void travel(e.shiftKey || e.key.toLowerCase() === 'y' ? 'redo' : 'undo', reload) }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [reload])
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Enter' && e.shiftKey && changes && !(e.target as HTMLElement).closest('input,textarea,.term,.cm-editor')) { e.preventDefault(); void deploy() } if (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setAdd(true) } }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [changes, deploy])
  if (!data) return <main className="frame"><p className="dim pad">{error || 'Loading…'}</p></main>
  const c: Ctx = { env: data, reload, server }, s = data.services.find(x => x.id === sel), side = [['', 'Architecture', Network], ['observability', 'Observability', ChartNoAxesColumn], ['settings', 'Settings', Settings]] as const
  return <div className="proj"><nav className="side" aria-label="Project">{side.map(([k, l, I]) => <button type="button" key={k} title={l} aria-label={l} aria-current={k ? view === k : !['observability', 'settings'].includes(view)} onClick={() => go(k ? `${base}/${k}` : base)}><I size={19} /></button>)}</nav>
    <main className="frame">{view === 'settings' ? <ProjectSettings {...c} p={p} refresh={refresh} /> : view === 'observability' ? <Observability {...c} /> : <>
      <ReactFlowProvider><Canvas {...c} sel={sel} open={open} onAdd={() => setAdd(true)} /></ReactFlowProvider>
      {!!changes && <div className="apply" role="status"><span>Apply {changes} change{changes > 1 ? 's' : ''}</span><Btn onClick={() => setDetails(true)}>Details</Btn><Btn kind="primary" onClick={deploy}>Deploy <kbd>⇧+Enter</kbd></Btn></div>}
      {!s && <Btn className="create" onClick={() => setAdd(true)}><Plus size={16} />Create</Btn>}
      {s && <Panel {...c} s={s} tab={tab} setTab={t => go(`${base}/service/${s.id}/${t}`, true)} onClose={() => open(null)} />}</>}</main>
    {add && <dialog className="pal-dialog" ref={d => { if (d && !d.open) d.showModal() }} aria-label="Create a service" onCancel={e => { e.preventDefault(); setAdd(false) }} onMouseDown={e => { if (e.target === e.currentTarget) setAdd(false) }}><Palette project server={server} onCreate={async (create, dep) => { const r = await api(`/envs/${envId}/services`, 'POST', { create, deploy: dep }); setAdd(false); await reload(); if (r.created.length === 1) open(r.created[0]) }} /></dialog>}
    {details && <Modal title={`${changes} change${changes > 1 ? 's' : ''} to apply`} onClose={() => setDetails(false)}><ul className="changes">{data.changes.map((x, i) => <li key={i}><span className={`tag ${x.type}`}>{x.type === 'new' ? 'New' : 'Edited'}</span><b>{x.name}</b><span className="dim">{x.type === 'new' ? 'will be created' : x.field}</span></li>)}</ul><footer><Btn kind="danger" onClick={() => { if (confirm('Discard all pending changes? New services that were never deployed will be deleted.')) void act(async () => { await api(`/envs/${envId}/discard`, 'POST'); setDetails(false); open(null); await reload() }, 'Changes discarded') }}>Discard changes</Btn><Btn kind="primary" onClick={deploy}>Deploy</Btn></footer></Modal>}
  </div>
}
