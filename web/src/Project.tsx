import { Data, EnvLogs, LogsTab, Overview, Sandboxes } from './Database.tsx'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Background, BackgroundVariant, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Box as Box_, Braces, ChartNoAxesColumn, Clipboard, Grip, Group, Power, RefreshCw, RotateCcw, SlidersHorizontal, Terminal, Trash2, Zap, HardDrive, Maximize, Minus, Network, Plus, Play, Redo2, Settings, Undo2, X } from 'lucide-react'
import { act, api, clearHistory, copy, shellCommand, go, record, travel, useHistory, usePoll, type Ctx, type EnvView, type ServerInfo, type ServiceView } from './api.ts'
import { Btn, Confirm, Field, Icon, Modal, Toggle } from './ui.tsx'
import { ContextMenu, type Entry } from './ContextMenu.tsx'
import { Palette } from './Palette.tsx'
import { Console, Credentials, Deployments, Files, Metrics, MetricsGrid, RangeMenu, VarEditor, Variables, patch } from './Tabs.tsx'
import { Backups } from './Server.tsx'
import { ServiceSettings } from './Settings.tsx'
/** Nombre visible de cada pestaña; la clave va en la URL. */
const TAB: Record<string, string> = { Files: 'Archivos', Credentials: 'Credenciales', Deployments: 'Deploys', Backups: 'Backups', Variables: 'Variables', Metrics: 'Métricas', Settings: 'Ajustes', Source: 'Código', Console: 'Consola', Data: 'Datos', Overview: 'Resumen', Logs: 'Logs' }
const FIELD: Record<string, string> = { source: 'origen', port: 'puerto', domains: 'dominios', tcp: 'proxy TCP', volumes: 'volúmenes', args: 'argumentos', start: 'comando de arranque', build: 'comando de compilación', preDeploy: 'comando previo al deploy', builder: 'constructor', rootDir: 'carpeta raíz', outputDir: 'carpeta de salida', watch: 'rutas vigiladas', replicas: 'réplicas', cpu: 'límite de CPU', memMb: 'límite de memoria', cron: 'horario cron', healthPath: 'ruta del healthcheck', healthTimeout: 'tiempo máximo del healthcheck', restart: 'política de reinicio', autoDeploy: 'deploy automático', waitCi: 'esperar a CI', files: 'archivos de configuración', sleep: 'dormir sin visitas' }
const Editor = lazy(() => import('./Editor.tsx'))

const ST: Record<string, [string, string]> = { ACTIVE: ['En línea', 'ok'], SLEEPING: ['Dormido', 'nap'], COMPLETED: ['Terminado', 'ok'], CRASHED: ['Caído', 'bad'], FAILED: ['Falló el deploy', 'bad'], QUEUED: ['En cola', 'warn'], BUILDING: ['Compilando', 'warn'], DEPLOYING: ['Desplegando', 'warn'], NEW: ['Listo para desplegar', ''], REMOVED: ['Apagado', ''], SKIPPED: ['Apagado', ''] }
type SNode = Node<{ s: ServiceView; dirty: boolean; active: boolean }, 'service'>
function Card({ data: { s, dirty, active } }: NodeProps<SNode>) {
  const [t, c] = ST[s.status] ?? ST.NEW
  return <div className={`card ${active ? 'active' : ''} ${s.isNew ? 'new' : dirty ? 'dirty' : ''}`}><Handle type="target" position={Position.Top} isConnectable={false} /><div className="card-main">{(s.isNew || dirty) && <span className="tag">{s.isNew ? 'Nuevo' : 'Editado'}</span>}<header><Icon name={s.icon} px size={26} mono={s.icon === 'github'} /><div><b>{s.name}</b>{s.config.domains[0] && <small>{s.config.domains[0]}</small>}</div></header><footer className={c}><span className={`dot ${c}`} />{s.config.cron && s.status === 'ACTIVE' ? 'Programado' : t}{s.config.replicas > 1 && <em>{s.config.replicas} réplicas</em>}</footer></div>{s.config.volumes.map(v => <div className="vol" key={v.name}><HardDrive size={16} />{v.name}</div>)}<Handle type="source" position={Position.Bottom} isConnectable={false} /></div>
}
type GNode = Node<{ name: string; ids: string[]; rename: (n: string, ids: string[], v: string | null) => void }, 'box'>
const Box = ({ data: d }: NodeProps<GNode>) => <div className="box"><button type="button" className="nodrag" title="Renombrar grupo" onClick={() => { const v = prompt('Nombre del grupo', d.name)?.trim(); if (v && v !== d.name) d.rename(d.name, d.ids, v.slice(0, 60)) }}>{d.name}</button><button type="button" className="nodrag" aria-label={`Desagrupar ${d.name}`} title="Desagrupar" onClick={() => d.rename(d.name, d.ids, null)}><X size={14} /></button></div>
const types = { service: Card, box: Box }

/** El recuadro de un grupo rodea a sus servicios. */
function boxes(env: EnvView, old: (SNode | GNode)[], rename: (n: string | null, ids: string[], v: string | null) => void): GNode[] {
  return [...new Set(env.services.flatMap(s => s.grp ?? []))].map(name => {
    const m = env.services.filter(s => s.grp === name), h = (s: ServiceView) => old.find(o => o.id === s.id)?.measured?.height ?? 150 + s.config.volumes.length * 45, x = Math.min(...m.map(s => s.x)) - 24, y = Math.min(...m.map(s => s.y)) - 54, id = `box:${name}`, o = old.find(n => n.id === id)
    return { id, type: 'box', zIndex: -1, selectable: false, focusable: false, position: o?.dragging ? o.position : { x, y }, width: Math.max(...m.map(s => s.x)) + 312 - x, height: Math.max(...m.map(s => s.y + h(s))) + 24 - y, data: { name, ids: m.map(s => s.id), rename } }
  })
}
function Canvas({ env, reload, server, sel, open, onAdd }: Ctx & { sel: string | null; open: (id: string | null, tab?: string) => void; onAdd: () => void }) {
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
  const [ctx, setCtx] = useState<{ x: number; y: number; items: Entry[] } | null>(null), [del, setDel] = useState<ServiceView | null>(null), shut = useCallback(() => setCtx(null), [])
  const newGroup = (old: string | null, ids: string[]) => { const v = prompt('Nombre del grupo')?.trim(); if (v) void group(old, ids, v.slice(0, 60)) }
  const serviceMenu = (s: ServiceView): Entry[] => {
    const I = '1rem', ids = picked.length > 1 && picked.includes(s.id) ? picked : [s.id], groups = [...new Set(env.services.flatMap(x => x.grp ?? []))].filter(g => ids.length > 1 || g !== s.grp), id = s.latest?.id, db = s.kind === 'database', c = { env, reload, server }
    const setGroup = (v: string | null) => act(async () => { const was = ids.map(i => [i, env.services.find(x => x.id === i)?.grp ?? null] as const), put = async (l: readonly (readonly [string, string | null])[]) => { for (const [i, g] of l) await api(`/services/${i}`, 'PATCH', { group: g }) }, now = ids.map(i => [i, v] as const); await put(now); record({ undo: () => put(was), redo: () => put(now) }); await reload() })
    const dep = (a: string, m: string) => act(async () => { await api(`/deployments/${id}/${a}`, 'POST', {}); await reload() }, m)
    return [
      { icon: <Group size={I} />, label: ids.length > 1 ? `Agrupar ${ids.length} servicios` : 'Grupo', sub: [...groups.map(g => ({ label: g, run: () => void setGroup(g) })), ...(groups.length ? [null] : []), { icon: <Plus size={I} />, label: 'Grupo nuevo', run: () => { const v = prompt('Nombre del grupo')?.trim(); if (v) void setGroup(v.slice(0, 60)) } }, ...(s.grp ? [{ icon: <X size={I} />, label: `Sacar de ${s.grp}`, run: () => void setGroup(null) }] : [])] },
      { icon: <Terminal size={I} />, label: 'Copiar comando de consola', off: !s.live, run: () => void copy(shellCommand(server.prefix, s.id)) },
      { icon: <HardDrive size={I} />, label: 'Agregar volumen', off: s.config.replicas > 1, run: () => { const m = prompt('¿En qué carpeta del contenedor querés guardar los archivos?', '/data')?.trim(); if (!m) return; let n = `${s.slug}-volume`, i = 2; while (s.config.volumes.some(v => v.name === n)) n = `${s.slug}-volume-${i++}`; void patch(c, s.id, { volumes: [...s.config.volumes, { name: n, mount: m }] }) } },
      { icon: <SlidersHorizontal size={I} />, label: 'Acciones', sub: [
        { icon: <RefreshCw size={I} />, label: 'Desplegar', run: () => { if (!db || s.isNew || confirm(`¿Volver a desplegar ${s.name}? Sus conexiones se cortan unos segundos.`)) void act(async () => { await api(`/services/${s.id}/deploy`, 'POST'); await reload() }, 'Desplegando') } },
        { icon: <RotateCcw size={I} />, label: 'Reiniciar', off: s.status !== 'ACTIVE', run: () => { if (!db || confirm(`¿Reiniciar ${s.name}? Sus conexiones se cortan unos segundos.`)) void dep('restart', 'Reiniciado') } },
        { icon: <Power size={I} />, label: 'Detener', off: s.status !== 'ACTIVE', run: () => { if (confirm(`¿Detener ${s.name}? Deja de funcionar hasta que lo vuelvas a desplegar. Los datos se conservan.`)) void dep('remove', 'Detenido') } }] },
      null,
      { icon: <Zap size={I} />, label: 'Último deploy', run: () => open(s.id, db ? 'Overview' : 'Deployments') },
      { icon: <Braces size={I} />, label: 'Ver variables', run: () => open(s.id, 'Variables') },
      { icon: <ChartNoAxesColumn size={I} />, label: 'Ver métricas', run: () => open(s.id, 'Metrics') },
      { icon: <Settings size={I} />, label: 'Ver ajustes', run: () => open(s.id, 'Settings') },
      null,
      { icon: <Clipboard size={I} />, label: 'Duplicar', run: () => void act(async () => { const r = await api(`/services/${s.id}/duplicate`, 'POST', {}); await reload(); open(r.id, 'Settings') }, s.config.volumes.length ? 'Duplicado, con el volumen vacío' : 'Duplicado') },
      null,
      { icon: <Trash2 size={I} />, label: 'Borrar servicio', danger: true, run: () => setDel(s) }]
  }
  const show = (e: { preventDefault(): void; clientX?: number; clientY?: number; target?: EventTarget | null }, items: Entry[]) => { e.preventDefault(); let x = e.clientX ?? 0, y = e.clientY ?? 0; if (!x && !y) { const r = (e.target as HTMLElement).getBoundingClientRect(); x = r.left + 40; y = r.top + 40 } setCtx({ x, y, items }) }
  return <><ReactFlow onNodeContextMenu={(e, n) => { const s = env.services.find(x => x.id === n.id); show(e, s ? serviceMenu(s) : [{ icon: <Group size="1rem" />, label: 'Renombrar grupo', run: () => { const g = (n as GNode).data; newGroup(g.name, g.ids) } }, { icon: <X size="1rem" />, label: 'Desagrupar', run: () => { const g = (n as GNode).data; void group(g.name, g.ids, null) } }]) }}
    onPaneContextMenu={e => show(e as React.MouseEvent, [{ icon: <Plus size="1rem" />, label: 'Crear un servicio', run: onAdd }, null, { icon: <Grip size="1rem" />, label: 'Ordenar', off: !n, run: () => void tidy() }, { icon: <Maximize size="1rem" />, label: 'Ver todo', off: !n, run: () => void flow.fitView({ maxZoom: 1, padding: 0.25 }) }, null, { icon: <Undo2 size="1rem" />, label: 'Deshacer', off: !hist.back.length, run: () => void travel('undo', reload) }, { icon: <Redo2 size="1rem" />, label: 'Rehacer', off: !hist.fwd.length, run: () => void travel('redo', reload) }])}
    onMoveStart={e => { if (e) shut() }} nodes={nodes} edges={edges} nodeTypes={types} onNodesChange={onNodes} onNodeClick={(e, x) => { if (x.type === 'service' && !e.shiftKey) open(x.id) }} onPaneClick={() => open(null)} onNodeDragStart={(_, n) => { drag.current = n.type === 'box' ? { ...n.position, at: new Map(nodes.filter(x => (n as GNode).data.ids.includes(x.id)).map(x => [x.id, x.position])) } : null }}
    onNodeDrag={(_, n) => { const d = drag.current; if (d) setNodes(l => l.map(x => { const p = d.at.get(x.id); return p ? { ...x, position: { x: p.x + n.position.x - d.x, y: p.y + n.position.y - d.y } } : x })) }}
    onNodeDragStop={(_, n, all) => { const d = drag.current; drag.current = null; void move(d ? [...d.at].map(([id, p]) => ({ id, x: p.x + n.position.x - d.x, y: p.y + n.position.y - d.y })) : all.filter(x => x.type === 'service').map(x => ({ id: x.id, x: x.position.x, y: x.position.y }))) }} onKeyDown={e => { if (e.key === 'Enter') { const id = (e.target as HTMLElement).closest('[data-id]')?.getAttribute('data-id'); if (id) open(id) } }} deleteKeyCode={null} minZoom={0.3} maxZoom={1.5} snapToGrid snapGrid={[20, 20]} forceColorMode="dark" proOptions={{ hideAttribution: true }} ariaLabelConfig={{ 'node.a11yDescription.default': 'Enter abre el servicio.', 'node.a11yDescription.keyboardDisabled': 'Enter abre el servicio.', 'edge.a11yDescription.default': 'Conexión entre servicios.' }}><Background variant={BackgroundVariant.Dots} gap={24} size={1.6} color="#2f2b40" /></ReactFlow>
    {ctx && <ContextMenu {...ctx} onClose={shut} />}
    {del && <Confirm title="Borrar servicio" text={`${del.name} y todos los datos de sus volúmenes se van a borrar para siempre.`} word={del.name} action="Borrar servicio" onClose={() => setDel(null)} onOk={async () => { const r = await act(() => api(`/services/${del.id}`, 'DELETE', { confirm: del.name }), 'Servicio borrado'); if (r) { if (sel === del.id) open(null); setDel(null); await reload() } }} />}
    {!n && <div className="canvas-empty"><p>Este entorno está vacío</p><Btn kind="primary" onClick={onAdd}><Plus size="1rem" />Crear un servicio</Btn></div>}
    {picked.length > 1 && !sel && <div className="sel-bar"><span>{picked.length} elegidos</span><Btn onClick={() => { const v = prompt('Nombre del grupo')?.trim(); if (v) void group(null, picked, v.slice(0, 60)) }}>Agrupar</Btn></div>}
    <div className="ctl"><div><button type="button" title="Ordenar" aria-label="Ordenar" onClick={tidy}><Grip size=".9375rem" /></button></div><div><button type="button" title="Acercar" aria-label="Acercar" onClick={() => void flow.zoomIn()}><Plus size=".9375rem" /></button><button type="button" title="Alejar" aria-label="Alejar" onClick={() => void flow.zoomOut()}><Minus size=".9375rem" /></button><button type="button" title="Ver todo" aria-label="Ver todo" onClick={() => void flow.fitView({ maxZoom: 1, padding: 0.25 })}><Maximize size=".875rem" /></button></div><div><button type="button" title="Deshacer (Ctrl+Z)" aria-label="Deshacer" disabled={!hist.back.length} onClick={() => void travel('undo', reload)}><Undo2 size=".9375rem" /></button><button type="button" title="Rehacer (Ctrl+Shift+Z)" aria-label="Rehacer" disabled={!hist.fwd.length} onClick={() => void travel('redo', reload)}><Redo2 size=".9375rem" /></button></div></div></>
}

function Code({ s, ...c }: Ctx & { s: ServiceView }) {
  const saved = s.config.source.type === 'function' ? s.config.source.code : '', [code, set] = useState(saved)
  const deploy = () => act(async () => { if (code !== saved) await api(`/services/${s.id}`, 'PATCH', { config: { source: { type: 'function', code } } }); await api(`/services/${s.id}/deploy`, 'POST'); await c.reload() }, 'Desplegando')
  return <div className="fn"><Suspense fallback={<p className="dim pad">Cargando el editor…</p>}><Editor value={code} onChange={set} /></Suspense><footer><Btn disabled={code === saved} onClick={() => void patch(c, s.id, { source: { type: 'function', code } })}>Guardar</Btn><Btn kind="primary" onClick={deploy}><Play size=".9375rem" />Desplegar servicio</Btn></footer></div>
}
function Panel({ s, tab, setTab, onClose, ...c }: Ctx & { s: ServiceView; tab: string; setTab: (t: string) => void; onClose: () => void }) {
  const tabs = s.kind === 'bucket' ? ['Files', 'Credentials', 'Deployments', 'Backups', 'Variables', 'Metrics', 'Settings'] : s.kind === 'function' ? ['Source', 'Deployments', 'Variables', 'Metrics', 'Console', 'Settings'] : s.kind === 'database' ? ['Overview', ...(['postgres', 'mysql'].includes(s.icon) ? ['Data'] : []), 'Backups', 'Metrics', 'Logs', 'Console', 'Settings'] : ['Deployments', ...(s.config.volumes.length ? ['Backups'] : []), 'Variables', 'Metrics', 'Console', 'Settings']
  const def = s.kind === 'bucket' && s.isNew ? 'Settings' : s.kind === 'function' && s.isNew ? 'Source' : s.kind === 'database' ? 'Overview' : 'Deployments', t = tabs.includes(tab) || (tab === 'Variables' && s.kind === 'database') ? tab : def, p = { ...c, s, setTab }
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]') && !(e.target as HTMLElement).closest('.term,.cm-editor,input,textarea')) onClose() }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [onClose])
  const V = { Backups, Deployments, Variables, Metrics, Console, Data, Overview, Logs: LogsTab, Files, Credentials, Source: Code }[t]
  return <aside className="panel" aria-label={s.name}><header><Icon name={s.icon} size={34} mono={s.icon === 'github'} /><h1>{s.name}</h1><Btn kind="icon" aria-label="Cerrar panel" onClick={onClose}><X size="1.25rem" /></Btn></header><nav className="tabs" role="tablist">{tabs.map(x => <button type="button" role="tab" aria-selected={x === t} key={x} onClick={() => setTab(x)}>{TAB[x]}</button>)}</nav><div className="scroll" role="tabpanel" key={s.id + t}>{t === 'Settings' ? <ServiceSettings {...p} onClose={onClose} /> : V && <V {...p} />}</div></aside>
}

export interface ProjectInfo { id: string; name: string; envs: { id: string; name: string; pr: object | null }[]; previews: { on: boolean }; services: { name: string; icon: string; status: string }[] }
function ProjectSettings({ p, refresh, ...c }: Ctx & { p: ProjectInfo; refresh: () => Promise<void> }) {
  const [del, setDel] = useState<'project' | 'env' | null>(null)
  return <div className="page"><h1>Ajustes del proyecto</h1>
    <section className="block"><h2>General</h2><label className="lbl">Nombre del proyecto<Field aria-label="Nombre del proyecto" value={p.name} onSave={v => void act(async () => { await api(`/projects/${p.id}`, 'PATCH', { name: v }); await refresh() }, 'Guardado')} /></label></section>
    <section className="block"><h2>Previews de pull requests</h2><p className="dim">Cada pull request abierto tiene su propia copia de {p.envs[0].name}, con su propia URL y bases de datos vacías. Se actualiza con cada push y se borra cuando se cierra el pull request. Los pull requests de forks se ignoran, porque podrían leer tus variables.</p><Toggle on={p.previews.on} label="Crear entornos de preview" onChange={v => { if (v || confirm('Esto borra los entornos de preview actuales. ¿Continuar?')) void act(async () => { await api(`/projects/${p.id}`, 'PATCH', { previews: v }); await refresh() }, 'Guardado') }} /></section>
    <section className="block"><h2>Variables compartidas · {c.env.env.name}</h2><p className="dim">Usalas en cualquier servicio con <code>{'${{shared.NOMBRE}}'}</code>. Para aplicar los cambios, volvé a desplegar los servicios que las usan.</p><VarEditor vars={c.env.env.shared} onSave={v => act(async () => { await api(`/envs/${c.env.env.id}/shared`, 'PUT', { vars: v }); await c.reload() })} /></section>
    <section className="block"><h2>Zona de peligro</h2><div className="btns">{p.envs.length > 1 && <Btn kind="danger" onClick={() => setDel('env')}>Borrar entorno {c.env.env.name}</Btn>}<Btn kind="danger" onClick={() => setDel('project')}>Borrar proyecto</Btn></div></section>
    {del && <Confirm title={del === 'env' ? 'Borrar entorno' : 'Borrar proyecto'} text="Todos sus servicios, bases de datos y volúmenes se van a borrar para siempre." word={del === 'env' ? c.env.env.name : p.name} action="Borrar" onClose={() => setDel(null)} onOk={async () => { const r = await act(() => del === 'env' ? api(`/envs/${c.env.env.id}`, 'DELETE', { confirm: c.env.env.name }) : api(`/projects/${p.id}`, 'DELETE', { confirm: p.name }), 'Borrado'); if (r) { await refresh(); go(del === 'env' ? `/project/${p.id}/${p.envs.find(e => e.id !== c.env.env.id)!.id}` : '/') } }} />}
  </div>
}
function Observability({ open, ...c }: Ctx & { open: (id: string) => void }) { const { env, server } = c, [r, set] = useState(15), [v, setV] = useState<'m' | 'l'>('m'); return <div className="page wide"><div className="page-h"><h1>Observabilidad</h1><RangeMenu range={r} set={set} /></div><div className="seg views">{([['m', 'Métricas'], ['l', 'Logs']] as const).map(([k, l]) => <button type="button" key={k} aria-pressed={v === k} onClick={() => setV(k)}>{l}</button>)}</div>{v === 'l' ? <EnvLogs {...c} minutes={r} open={open} /> : env.services.map(s => <MetricsGrid key={s.id} s={s} server={server} range={r} compact />)}{!env.services.length && <p className="dim">Todavía no hay servicios</p>}</div> }

export function Project({ p, envId, view, server, refresh }: { p: ProjectInfo; envId: string; view: string; server: ServerInfo; refresh: () => Promise<void> }) {
  const { data, error, reload } = usePoll<EnvView>(`/envs/${envId}`, 2000), base = `/project/${p.id}/${envId}`, sel = view.startsWith('service/') ? view.split('/')[1] : null, tab = view.split('/')[2] ?? ''
  const [add, setAdd] = useState(false), [details, setDetails] = useState(false)
  const open = useCallback((id: string | null, t?: string) => go(id ? `${base}/service/${id}${t ? `/${t}` : ''}` : base), [base])
  const deploy = useCallback(() => act(async () => { await api(`/envs/${envId}/deploy`, 'POST'); setDetails(false); await reload() }, 'Desplegando los cambios'), [envId, reload])
  const changes = data?.changes.length ?? 0
  useEffect(() => clearHistory, [envId])
  useEffect(() => { const f = (e: KeyboardEvent) => { if (!(e.ctrlKey || e.metaKey) || !['z', 'y'].includes(e.key.toLowerCase()) || (e.target as HTMLElement).closest('input,textarea,.term,.cm-editor,dialog')) return; e.preventDefault(); void travel(e.shiftKey || e.key.toLowerCase() === 'y' ? 'redo' : 'undo', reload) }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [reload])
  useEffect(() => { const f = (e: KeyboardEvent) => { if (e.key === 'Enter' && e.shiftKey && changes && !(e.target as HTMLElement).closest('input,textarea,.term,.cm-editor')) { e.preventDefault(); void deploy() } if (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); setAdd(true) } }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f) }, [changes, deploy])
  if (!data) return <main className="frame"><p className="dim pad">{error || 'Cargando…'}</p></main>
  const c: Ctx = { env: data, reload, server }, s = data.services.find(x => x.id === sel), side = [['', 'Arquitectura', Network], ['observability', 'Observabilidad', ChartNoAxesColumn], ['sandboxes', 'Sandboxes', Box_], ['settings', 'Ajustes', Settings]] as const
  return <div className="proj"><nav className="side" aria-label="Proyecto">{side.map(([k, l, I]) => <button type="button" key={k} title={l} aria-label={l} aria-current={k ? view === k : !['observability', 'sandboxes', 'settings'].includes(view)} onClick={() => go(k ? `${base}/${k}` : base)}><I size="1rem" /></button>)}</nav>
    <main className="frame">{view === 'settings' ? <ProjectSettings {...c} p={p} refresh={refresh} /> : view === 'observability' ? <Observability {...c} open={open} /> : view === 'sandboxes' ? <Sandboxes {...c} open={(id, t) => go(`${base}/service/${id}${t ? `/${t}` : ''}`)} /> : <>
      <ReactFlowProvider><Canvas {...c} sel={sel} open={open} onAdd={() => setAdd(true)} /></ReactFlowProvider>
      {!!changes && <div className="apply" role="status"><span>Aplicar {changes} cambio{changes > 1 ? 's' : ''}</span><Btn onClick={() => setDetails(true)}>Detalles</Btn><Btn kind="primary" onClick={deploy}>Desplegar <kbd>⇧+Enter</kbd></Btn></div>}
      {!s && <Btn className="create" onClick={() => setAdd(true)}><Plus size="1rem" />Crear</Btn>}
      {s && <Panel {...c} s={s} tab={tab} setTab={t => go(`${base}/service/${s.id}/${t}`, true)} onClose={() => open(null)} />}</>}</main>
    {add && <dialog className="pal-dialog" ref={d => { if (d && !d.open) d.showModal() }} aria-label="Crear un servicio" onCancel={e => { e.preventDefault(); setAdd(false) }} onMouseDown={e => { if (e.target === e.currentTarget) setAdd(false) }}><Palette project server={server} onCreate={async (create, dep) => { const r = await api(`/envs/${envId}/services`, 'POST', { create, deploy: dep }); setAdd(false); await reload(); if (r.created.length === 1) open(r.created[0]) }} /></dialog>}
    {details && <Modal title={`${changes} cambio${changes > 1 ? 's' : ''} para aplicar`} onClose={() => setDetails(false)}><ul className="changes">{data.changes.map((x, i) => <li key={i}><span className={`tag ${x.type}`}>{x.type === 'new' ? 'Nuevo' : 'Editado'}</span><b>{x.name}</b><span className="dim">{x.type === 'new' ? 'se va a crear' : FIELD[x.field] ?? x.field}</span></li>)}</ul><footer><Btn kind="danger" onClick={() => { if (confirm('¿Descartar todos los cambios pendientes? Los servicios nuevos que nunca se desplegaron se van a borrar.')) void act(async () => { await api(`/envs/${envId}/discard`, 'POST'); setDetails(false); open(null); await reload() }, 'Cambios descartados') }}>Descartar cambios</Btn><Btn kind="primary" onClick={deploy}>Desplegar</Btn></footer></Modal>}
  </div>
}
