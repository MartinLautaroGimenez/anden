import { useEffect, useMemo, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { Braces, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, Clock, CornerDownRight, Eye, EyeOff, File as FileIcon, Folder, Globe, KeyRound, LoaderCircle, Maximize2, Play, Plug, Plus, Search, Sparkles, Trash2, Upload, X } from 'lucide-react'
import { act, ago, api, askClaude, bytes, copy, record, usePoll, ws, type Config, type Ctx, type Deployment, type MetricPoint, type ServiceView } from './api.ts'
import { Avatar, Btn, CopyBtn, Icon, Item, Menu, Modal } from './ui.tsx'

type P = Ctx & { s: ServiceView }
export const patch = (c: Ctx, id: string, config: Partial<Config>) => act(async () => {
  const cur = c.env.services.find(s => s.id === id)?.config, send = (x: object) => api(`/services/${id}`, 'PATCH', { config: x })
  await send(config)
  if (cur) { const old = Object.fromEntries(Object.keys(config).map(k => [k, cur[k as keyof Config]])); record({ undo: () => send(old), redo: () => send(config) }) }
  await c.reload()
})

/* ---------- Deployments ---------- */
type Dep = Omit<Deployment, 'config' | 'base' | 'repoFile' | 'containers'> & { replicas: number; builder: string }
const BUSY = ['QUEUED', 'BUILDING', 'DEPLOYING'], LIVE = ['ACTIVE', 'SLEEPING', 'CRASHED', 'COMPLETED']
export function Deployments({ s, server, reload }: P) {
  const { data, reload: again } = usePoll<Dep[]>(`/services/${s.id}/deployments`, 1500)
  const [open, setOpen] = useState<{ d: Dep; tab: 'build' | 'deploy' } | null>(null), [hist, setHist] = useState(true), [skipped, setSkipped] = useState(true)
  if (!data) return <p className="dim pad">Loading…</p>
  const top = data.filter((d, i) => BUSY.includes(d.status) || LIVE.includes(d.status) || (i === 0 && d.status === 'FAILED')), rest = data.filter(d => !top.includes(d) && (skipped || d.status !== 'SKIPPED'))
  const doIt = (d: Dep, a: string, m: string) => act(async () => { await api(`/deployments/${d.id}/${a}`, 'POST', {}); await again(); await reload() }, m)
  const card = (d: Dep) => { const live = LIVE.includes(d.status), busy = BUSY.includes(d.status); return <article key={d.id} className={`dep ${d.status.toLowerCase()}`}>
    <div className="dep-main"><span className={`badge ${d.status.toLowerCase()}`}>{d.status}</span><Avatar name={d.author ?? s.name} /><button type="button" className="dep-t" onClick={() => setOpen({ d, tab: live ? 'deploy' : 'build' })}><b>{d.message}</b><small>{ago(d.created)} via {d.via}{d.sha && <> · <code>{d.sha.slice(0, 7)}</code></>}</small></button>
      {(d.status === 'FAILED' || d.status === 'CRASHED') && <Btn onClick={() => askClaude(`Why did the deployment ${d.id} of ${s.name} fail, and how do I fix it?`)}><Sparkles size={14} />Explain</Btn>}
      {d.status === 'SLEEPING' && <Btn onClick={() => doIt(d, 'wake', 'Service awake')}>Wake up</Btn>}
      {(live || busy || d.status === 'FAILED') && <Btn onClick={() => setOpen({ d, tab: live ? 'deploy' : 'build' })}>View logs</Btn>}
      <Menu label="Deployment actions"><Item onClick={() => setOpen({ d, tab: 'build' })}>Build logs</Item><Item onClick={() => setOpen({ d, tab: 'deploy' })}>Deploy logs</Item>{!busy && <Item onClick={() => doIt(d, d.status === 'REMOVED' ? 'rollback' : 'redeploy', 'Deploying')}>{d.status === 'REMOVED' ? 'Rollback' : 'Redeploy'}</Item>}{live && <>{d.status !== 'SLEEPING' && <Item onClick={() => doIt(d, 'restart', 'Restarted')}>Restart</Item>}<Item danger onClick={() => doIt(d, 'remove', 'Deployment removed')}>Remove</Item></>}</Menu></div>
    {top.includes(d) && <div className="dep-foot">{busy ? <LoaderCircle size={16} className="spin" /> : ['ACTIVE', 'SLEEPING', 'COMPLETED'].includes(d.status) ? <CircleCheck size={16} /> : <CircleAlert size={16} />}<span>{busy ? { QUEUED: 'Waiting in queue', BUILDING: 'Building the image', DEPLOYING: 'Starting and checking health' }[d.status as 'QUEUED'] : d.status === 'ACTIVE' ? 'Deployment successful' : d.status === 'SLEEPING' ? 'Sleeping. The next visit wakes it up.' : d.status === 'COMPLETED' ? 'The process finished' : d.error ?? 'The container stopped unexpectedly'}</span></div>}
  </article> }
  return <div className="body">
    <div className="dep-info">{s.config.domains[0] ? <a href={`${server.scheme}://${s.config.domains[0]}${server.port}`} target="_blank" rel="noreferrer"><Globe size={15} />{s.config.domains[0]}</a> : <span className="dim"><Globe size={15} />Not exposed to the internet</span>}<span className="dim right">{s.config.cron ? <><Clock size={14} />{s.config.cron} UTC</> : `${s.config.replicas} Replica${s.config.replicas > 1 ? 's' : ''}`}</span></div>
    {top.map(card)}
    {!data.length && <div className="empty"><p>No deployments yet</p><span className="dim">Review the settings and press Deploy.</span></div>}
    {!!rest.length && <><div className="hist"><button type="button" onClick={() => setHist(!hist)} aria-expanded={hist}>{hist ? <ChevronDown size={16} /> : <ChevronRight size={16} />}HISTORY</button>{data.some(d => d.status === 'SKIPPED') && <button type="button" className="dim right" onClick={() => setSkipped(!skipped)}>{skipped ? 'Hide' : 'Show'} skipped</button>}</div>{hist && rest.map(card)}</>}
    {open && <Logs d={data.find(x => x.id === open.d.id) ?? open.d} tab={open.tab} onClose={() => setOpen(null)} />}
  </div>
}
const COLORS: Record<string, string> = { 31: 'c-red', 32: 'c-green', 33: 'c-yellow', 34: 'c-blue', 35: 'c-purple', 36: 'c-blue', 90: 'dim', 91: 'c-red', 92: 'c-green', 93: 'c-yellow' }
function Line({ text, time }: { text: string; time: boolean }) {
  const m = time ? /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?/.exec(text) : null, parts = (m ? text.slice(m[0].length) : text).split(/\x1b\[([\d;]*)m/)
  let cls = ''
  return <div>{m && <time>{new Date(m[1]).toLocaleTimeString()}</time>}<span>{parts.map((p, i) => { if (i % 2) { cls = p.split(';').map(c => COLORS[c]).find(Boolean) ?? ''; return null } return p && <span key={i} className={cls}>{p.replace(/\x1b\[[\d;?]*[A-Za-z]/g, '')}</span> })}</span></div>
}
function Logs({ d, tab, onClose }: { d: Dep; tab: 'build' | 'deploy'; onClose: () => void }) {
  const [t, setT] = useState(tab), [text, setText] = useState(''), [q, setQ] = useState(''), ref = useRef<HTMLDivElement>(null), stick = useRef(true), live = LIVE.includes(d.status)
  useEffect(() => { setText(''); let buf = '', raf = 0; const k = ws(`/${t === 'build' ? 'build' : 'logs'}/${d.id}`); k.onmessage = e => { buf += e.data; if (!raf) raf = requestAnimationFrame(() => { raf = 0; const b = buf; buf = ''; setText(o => (o + b).slice(-1_000_000)) }) }; return () => { k.close(); cancelAnimationFrame(raf) } }, [t, d.id, live])
  useEffect(() => { if (stick.current && ref.current) ref.current.scrollTop = ref.current.scrollHeight }, [text])
  const all = useMemo(() => text.split('\n').filter((l, i, a) => l || i < a.length - 1), [text]), lines = (q ? all.filter(l => l.toLowerCase().includes(q.toLowerCase())) : all).slice(-4000)
  return <Modal wide title={d.message} onClose={onClose}><div className="log-bar"><div className="seg">{(['build', 'deploy'] as const).map(x => <button type="button" key={x} aria-pressed={t === x} onClick={() => setT(x)}>{x === 'build' ? 'Build Logs' : 'Deploy Logs'}</button>)}</div><label className="search"><Search size={15} /><input aria-label="Filter logs" placeholder="Filter logs" value={q} onChange={e => setQ(e.target.value)} /></label><CopyBtn text={lines.join('\n')} /></div>
    <div className="logs" ref={ref} onScroll={e => { const x = e.currentTarget; stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 40 }}>{lines.length ? lines.map((l, i) => <Line key={i} text={l} time={t === 'deploy'} />) : <span className="dim">No logs yet</span>}</div></Modal>
}

/* ---------- Variables ---------- */
export const parseEnv = (t: string): Record<string, string> => {
  const o: Record<string, string> = {}
  for (const m of t.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\r\n]*)[ \t]*\r?$/gm)) { const v = m[2]; o[m[1]] = v[0] === '"' && v.length > 1 && v.endsWith('"') ? v.slice(1, -1).replace(/\\([\s\S])/g, (_, c) => c === 'n' ? '\n' : c === 't' ? '\t' : c) : v[0] === "'" && v.length > 1 && v.endsWith("'") ? v.slice(1, -1) : v.trim() }
  return o
}
const dumpEnv = (v: Record<string, string>) => Object.entries(v).map(([k, x]) => `${k}=${/[\n"\\]|^['\s]|\s$/.test(x) ? `"${x.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"` : x}`).join('\n')
export function VarEditor({ vars, onSave, suggest = [] }: { vars: Record<string, string>; onSave: (v: Record<string, string>) => Promise<unknown>; suggest?: string[] }) {
  const [shown, setShown] = useState<Set<string>>(new Set()), [edit, setEdit] = useState<{ old: string | null; name: string; value: string } | null>(null), [raw, setRaw] = useState<string | null>(null), [q, setQ] = useState<string | null>(null)
  const keys = Object.keys(vars).sort().filter(k => !q || k.toLowerCase().includes(q.toLowerCase()))
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); if (!edit) return
    const n = { ...vars }; if (edit.old) delete n[edit.old]; n[edit.name.trim()] = edit.value; await onSave(n); setEdit(null)
  }
  const form = edit && <form className="var-form" onSubmit={save}><input className="input mono" aria-label="Variable name" placeholder="VARIABLE_NAME" autoFocus={!edit.name} required pattern="[A-Za-z_][A-Za-z0-9_]*" value={edit.name} onChange={e => setEdit({ ...edit, name: e.target.value })} onPaste={e => { const p = parseEnv(e.clipboardData.getData('text')); if (Object.keys(p).length && e.clipboardData.getData('text').includes('=')) { e.preventDefault(); void onSave({ ...vars, ...p }); setEdit(null) } }} /><input className="input mono" aria-label="Value" list="refs" placeholder="VALUE or ${{Service.VAR}}" autoFocus={!!edit.name} value={edit.value} onChange={e => setEdit({ ...edit, value: e.target.value })} /><Btn kind="primary" type="submit"><Check size={15} />{edit.old ? 'Save' : 'Add'}</Btn><Btn kind="icon" aria-label="Cancel" onClick={() => setEdit(null)}><X size={16} /></Btn></form>
  return <><datalist id="refs">{suggest.map(x => <option key={x} value={x} />)}</datalist>
    <div className="var-head"><h3>{Object.keys(vars).length} {Object.keys(vars).length === 1 ? 'Variable' : 'Variables'}</h3><Btn kind="icon" aria-label="Search variables" onClick={() => setQ(q === null ? '' : null)}><Search size={16} /></Btn>{q !== null && <input className="input slim" autoFocus aria-label="Search variables" value={q} onChange={e => setQ(e.target.value)} />}<span className="right" /><Btn kind="accent" className="plain" onClick={() => setRaw(dumpEnv(vars))}><Braces size={15} />Raw Editor</Btn><Btn kind="accent" onClick={() => setEdit({ old: null, name: '', value: '' })}><Plus size={15} />New Variable</Btn></div>
    {edit && !edit.old && form}
    <div className="vars">{keys.map(k => edit?.old === k ? <div key={k}>{form}</div> : <div className="var" key={k}><Braces size={15} className="dim" /><code>{k}</code><code className="val" title={shown.has(k) ? vars[k] : undefined}>{shown.has(k) ? vars[k] || <i className="dim">empty</i> : '*******'}</code><span className="var-act"><Btn kind="icon" aria-label={shown.has(k) ? `Hide ${k}` : `Show ${k}`} onClick={() => setShown(o => { const n = new Set(o); if (!n.delete(k)) n.add(k); return n })}>{shown.has(k) ? <EyeOff size={15} /> : <Eye size={15} />}</Btn><CopyBtn text={vars[k]} /></span><Menu label={`Actions for ${k}`}><Item onClick={() => setEdit({ old: k, name: k, value: vars[k] })}>Edit</Item><Item danger onClick={() => { const n = { ...vars }; delete n[k]; void onSave(n) }}>Remove</Item></Menu></div>)}</div>
    {raw !== null && <Modal wide title="Raw Editor" onClose={() => setRaw(null)}><p className="dim">One NAME=value per line. Variables you delete here are removed.</p><textarea className="input mono raw" autoFocus aria-label="Variables" spellCheck={false} value={raw} onChange={e => setRaw(e.target.value)} /><footer><Btn onClick={() => void copy(raw)}>Copy</Btn><Btn kind="primary" onClick={async () => { await onSave(parseEnv(raw)); setRaw(null) }}>Update Variables</Btn></footer></Modal>}
  </>
}
export function Variables(p: P) {
  const { s, env } = p, vars = s.config.vars, [prov, setProv] = useState(false), [hide, setHide] = useState(false)
  const save = (v: Record<string, string>) => patch(p, s.id, { vars: v })
  const others = env.services.filter(x => x.id !== s.id), dbs = others.flatMap(o => Object.keys(o.config.vars).filter(k => /_URL$|^ENDPOINT$/.test(k)).slice(0, 1).map(k => ({ o, k, ref: `\${{${o.name}.${k}}}` })))
  const suggest = [...others.flatMap(o => [...Object.keys(o.config.vars), ...Object.keys(o.provided)].map(k => `\${{${o.name}.${k}}}`)), ...Object.keys(env.env.shared).map(k => `\${{shared.${k}}}`)]
  const linked = dbs.filter(d => !Object.values(vars).some(v => v.includes(`{{${d.o.name}.`)))
  const free = (k: string) => { let n = k, i = 2; while (n in vars) n = `${k}_${i++}`; return n }
  return <div className="body">
    <VarEditor vars={vars} onSave={save} suggest={suggest} />
    {!!linked.length && !hide && s.kind !== 'database' && <div className="banner"><Plug size={16} />Trying to connect a database?{linked.map(d => <button type="button" key={d.o.id} onClick={() => save({ ...vars, [free(d.k)]: d.ref })}>Add {d.o.name}.{d.k}</button>)}<Btn kind="icon" aria-label="Dismiss" onClick={() => setHide(true)}><X size={15} /></Btn></div>}
    {!!Object.keys(env.env.shared).length && <div className="shared"><CornerDownRight size={15} />Shared variables:{Object.keys(env.env.shared).filter(k => !Object.values(vars).includes(`\${{shared.${k}}}`)).map(k => <button type="button" key={k} onClick={() => save({ ...vars, [free(k)]: `\${{shared.${k}}}` })}>+ {k}</button>)}</div>}
    <button type="button" className="prov" aria-expanded={prov} onClick={() => setProv(!prov)}>{prov ? <ChevronDown size={16} /> : <ChevronRight size={16} />}{Object.keys(s.provided).length} variables added by Andén</button>
    {prov && <div className="vars">{Object.entries(s.provided).map(([k, v]) => <div className="var" key={k}><Braces size={15} className="dim" /><code>{k}</code><code className="val">{v}</code><CopyBtn text={v} /></div>)}</div>}
  </div>
}

/* ---------- Métricas ---------- */
const RANGES: [number, string][] = [[15, 'Last 15 min'], [60, 'Last hour'], [360, 'Last 6 hours'], [1440, 'Last day'], [10080, 'Last 7 days']]
function nice(max: number, base: number) { if (max <= 0) return base; const p = base === 1024 ? 1 : 10 ** Math.floor(Math.log10(max)); for (const m of [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10]) if (m * p >= max * 1.05) return m * p; return max * 1.2 }
export function Chart({ title, sub, series, from, to, fmt }: { title: string; sub?: string; series: { name: string; color: string; pts: [number, number][] }[]; from: number; to: number; fmt: (n: number) => string }) {
  const [hover, setHover] = useState<number | null>(null), box = useRef<HTMLDivElement>(null), [w, setW] = useState(480)
  useEffect(() => { const o = new ResizeObserver(e => setW(Math.max(200, e[0].contentRect.width))); o.observe(box.current!); return () => o.disconnect() }, [])
  const H = 250, L = 94, B = 26, T = 10, top = nice(Math.max(0, ...series.flatMap(s => s.pts.map(p => p[1]))), 10), x = (t: number) => L + ((t - from) / (to - from)) * (w - L - 8), y = (v: number) => T + (1 - v / top) * (H - T - B)
  const ts = series[0]?.pts.map(p => p[0]) ?? [], near = hover === null || !ts.length ? null : ts.reduce((a, b) => Math.abs(b - hover) < Math.abs(a - hover) ? b : a)
  const long = to - from > 864e5, lab = (t: number) => long ? new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }) : new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const gap = Math.max(45_000, (to - from) / 40), d = (pts: [number, number][]) => pts.map((p, i) => `${i && p[0] - pts[i - 1][0] < gap ? 'L' : 'M'}${x(p[0]).toFixed(1)} ${y(p[1]).toFixed(1)}`).join('')
  return <section className="chart"><header><h3>{title}</h3>{sub && <span className="dim">{sub}</span>}<span className="right" />{series.length > 1 && series.map(s => <span className="key" key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</header><div ref={box}>
    {!ts.length ? <div className="no-data dim">No data in this period</div> : <svg width={w} height={H} role="img" aria-label={`${title}: ${series.map(s => `${s.name} ${fmt(s.pts.at(-1)?.[1] ?? 0)}`).join(', ')}`} onMouseMove={e => { const r = e.currentTarget.getBoundingClientRect(); setHover(from + ((e.clientX - r.left - L) / (w - L - 8)) * (to - from)) }} onMouseLeave={() => setHover(null)}>
      {[0, 0.250, 0.500, 0.750, 1].map(f => <g key={f}><line x1={L} x2={w - 8} y1={y(top * f)} y2={y(top * f)} className={f ? 'grid' : 'axis'} /><text x={L - 8} y={y(top * f) + 4} textAnchor="end">{fmt(top * f)}</text></g>)}
      {[0, 1, 2, 3].map(i => { const t = from + ((to - from) * (i + 0.500)) / 4; return <text key={i} x={x(t)} y={H - 6} textAnchor="middle">{lab(t)}</text> })}
      {series.map(s => <path key={s.name} d={d(s.pts)} fill="none" stroke={s.color} strokeWidth="1.700" strokeLinejoin="round" />)}
      {near !== null && <g><line x1={x(near)} x2={x(near)} y1={T} y2={H - B} className="cross" />{series.map(s => { const p = s.pts.find(q => q[0] === near); return p && <circle key={s.name} cx={x(near)} cy={y(p[1])} r="3.500" fill={s.color} /> })}</g>}
    </svg>}
    {near !== null && <div className="tip" style={{ left: Math.min(w - 150, Math.max(0, x(near) - 70)) }}>{new Date(near).toLocaleTimeString()}{series.map(s => <b key={s.name}>{series.length > 1 && `${s.name}: `}{fmt(s.pts.find(p => p[0] === near)?.[1] ?? 0)}</b>)}</div>}
  </div></section>
}
export function MetricsGrid({ s, server, range, compact }: { s: ServiceView; server: Ctx['server']; range: number; compact?: boolean }) {
  const { data } = usePoll<MetricPoint[]>(`/services/${s.id}/metrics?minutes=${range}`, 10_000)
  const to = Date.now(), from = to - range * 60_000, pts = (k: 'cpu' | 'mem' | 'rx' | 'tx' | 'disk') => (data ?? []).filter(p => p[k] !== null).map(p => [p.ts, p[k]] as [number, number])
  const cores = (n: number) => `${+n.toPrecision(2)} cores`, rate = (n: number) => `${bytes(n)}/s`, B = '#3b7ae0', V = '#9b4fe0'
  return <div className="charts"><Chart title={compact ? `${s.name} · CPU` : 'CPU'} sub={`Max ${s.config.cpu || server.cpus} vCPU`} series={[{ name: 'CPU', color: B, pts: pts('cpu') }]} {...{ from, to }} fmt={cores} /><Chart title={compact ? `${s.name} · Memory` : 'Memory'} sub={`Max ${bytes((s.config.memMb || server.memMb) * 1048576)}`} series={[{ name: 'Memory', color: V, pts: pts('mem') }]} {...{ from, to }} fmt={bytes} />
    {!compact && <><Chart title="Network Traffic" series={[{ name: 'In', color: B, pts: pts('rx') }, { name: 'Out', color: V, pts: pts('tx') }]} {...{ from, to }} fmt={rate} /><Chart title="Disk Usage" sub={s.config.volumes.length ? undefined : 'No volume'} series={[{ name: 'Disk', color: B, pts: pts('disk') }]} {...{ from, to }} fmt={bytes} /></>}</div>
}
export function RangeMenu({ range, set }: { range: number; set: (n: number) => void }) { return <Menu label="Time range" trigger={<><Clock size={15} />{RANGES.find(r => r[0] === range)![1]}</>}>{RANGES.map(([n, l]) => <Item key={n} onClick={() => set(n)}>{l}</Item>)}</Menu> }
export function Metrics(p: P) { const [r, set] = useState(15); return <div className="body wide"><div className="met-bar"><RangeMenu range={r} set={set} /></div><MetricsGrid s={p.s} server={p.server} range={r} /></div> }

/* ---------- Consola ---------- */
export function Console({ s }: P) {
  const ref = useRef<HTMLDivElement>(null), wrap = useRef<HTMLDivElement>(null), [st, setSt] = useState<'Connecting…' | 'Connected' | 'Disconnected'>('Connecting…'), [n, setN] = useState(0)
  useEffect(() => {
    const t = new XTerm({ fontFamily: "'JetBrains Mono Variable', monospace", fontSize: 13, cursorBlink: true, theme: { background: '#13151f', foreground: '#e6e4ee', cursor: '#a667e8', selectionBackground: '#4b2d6b' } }), fit = new FitAddon(); t.loadAddon(fit); t.open(ref.current!); fit.fit()
    setSt('Connecting…'); const k = ws(`/console/${s.id}`), size = () => { fit.fit(); if (k.readyState === 1) k.send(JSON.stringify({ cols: t.cols, rows: t.rows })) }
    k.binaryType = 'arraybuffer'; k.onopen = () => { t.focus() }; k.onmessage = e => { setSt('Connected'); setTimeout(size, 0); k.onmessage = m => t.write(typeof m.data === 'string' ? m.data : new Uint8Array(m.data)); t.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data)) }; k.onclose = () => setSt('Disconnected')
    t.onData(d => k.readyState === 1 && k.send(JSON.stringify({ d }))); const o = new ResizeObserver(size); o.observe(ref.current!)
    return () => { o.disconnect(); k.onclose = null; k.close(); t.dispose() }
  }, [s.id, n])
  return <div className="console" ref={wrap}><div className="con-bar"><code className="dim">{s.latest?.id.slice(0, 8)}</code><span className="right" />{st === 'Disconnected' && <Btn onClick={() => setN(n + 1)}>Reconnect</Btn>}<button type="button" onClick={() => void wrap.current?.requestFullscreen()}><Maximize2 size={13} />Full screen</button><span className={`dot ${st === 'Connected' ? 'ok' : st === 'Disconnected' ? 'bad' : 'warn'}`} />{st}</div><div className="term" ref={ref} /></div>
}

/* ---------- Datos ---------- */
type Cell = string | null
type Res = { columns: string[]; rows: Cell[][]; keys?: string[] }
type Edit = { save: (row: Cell[], col: string, v: Cell) => Promise<unknown>; del: (row: Cell[]) => void; add: (v: Record<string, string>) => Promise<unknown>; adding: boolean; close: () => void }
function Grid({ r, edit }: { r: Res; edit?: Edit }) {
  const [at, setAt] = useState<[number, number] | null>(null), can = edit && !!r.keys?.length
  return <div className="grid-wrap"><table><thead><tr>{r.columns.map((c, i) => <th key={i}>{c}{r.keys?.includes(c) && <KeyRound size={11} aria-label="Primary key" />}</th>)}{can && <th aria-label="Actions" />}</tr></thead><tbody>
    {edit?.adding && <NewRow r={r} edit={edit} />}
    {r.rows.map((x, i) => <tr key={i}>{x.map((c, j) => at?.[0] === i && at[1] === j ? <CellInput key={j} v={c} label={r.columns[j]} close={() => setAt(null)} save={v => edit!.save(x, r.columns[j], v)} /> : <td key={j} title={c ?? 'NULL'} tabIndex={can ? 0 : undefined} className={`${c === null ? 'dim' : ''} ${can ? 'can' : ''}`} onDoubleClick={() => can && setAt([i, j])} onKeyDown={e => { if (can && e.key === 'Enter') { e.preventDefault(); setAt([i, j]) } }}>{c ?? 'NULL'}</td>)}{can && <td className="act"><Btn kind="icon" aria-label="Delete row" onClick={() => edit.del(x)}><Trash2 size={14} /></Btn></td>}</tr>)}</tbody></table>{!r.rows.length && !edit?.adding && <p className="dim pad">No rows</p>}</div>
}
function CellInput({ v, label, save, close }: { v: Cell; label: string; save: (v: Cell) => Promise<unknown>; close: () => void }) {
  const [x, set] = useState(v ?? ''), done = useRef(false)
  const end = async (n: Cell) => { if (done.current) return; done.current = true; if (n !== v) await save(n); close() }
  return <td className="editing"><textarea aria-label={label} autoFocus rows={Math.min(6, x.split('\n').length)} value={x} onChange={e => set(e.target.value)} onFocus={e => e.target.select()} onBlur={() => void end(v === null && x === '' ? null : x)} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void end(x) } if (e.key === 'Escape') { done.current = true; close() } }} /><button type="button" onMouseDown={e => { e.preventDefault(); void end(null) }}>NULL</button></td>
}
function NewRow({ r, edit }: { r: Res; edit: Edit }) {
  const [v, set] = useState<Record<string, string>>({}), save = () => void edit.add(v)
  return <tr className="new-row">{r.columns.map((c, i) => <td key={c}><input aria-label={`New ${c}`} placeholder="default" autoFocus={!i} value={v[c] ?? ''} onChange={e => { const n = { ...v }; if (e.target.value) n[c] = e.target.value; else delete n[c]; set(n) }} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') save(); if (e.key === 'Escape') edit.close() }} /></td>)}<td className="act"><Btn kind="icon" aria-label="Save row" onClick={save}><Check size={15} /></Btn></td></tr>
}
export function Data({ s }: P) {
  const { data, error, reload } = usePoll<{ schema: string; name: string }[]>(s.status === 'ACTIVE' ? `/services/${s.id}/tables` : null), [t, setT] = useState<{ schema: string; name: string } | null>(null), [off, setOff] = useState(0), [q, setQ] = useState(''), [res, setRes] = useState<Res | null>(null), [busy, setBusy] = useState(false)
  const rows = usePoll<Res>(t ? `/services/${s.id}/rows?schema=${encodeURIComponent(t.schema)}&table=${encodeURIComponent(t.name)}&offset=${off}` : null)
  if (s.status !== 'ACTIVE') return <div className="empty"><p>The database is not running</p></div>
  const [adding, setAdding] = useState(false)
  const send = (x: object, m: string) => act(async () => { await api(`/services/${s.id}/rows`, 'POST', { schema: t!.schema, table: t!.name, ...x }); await rows.reload(); return true }, m)
  const key = (x: Cell[]) => Object.fromEntries(rows.data!.keys!.map(k => [k, x[rows.data!.columns.indexOf(k)]]))
  const edit: Edit = { adding, close: () => setAdding(false), save: (x, c, v) => send({ action: 'update', key: key(x), values: { [c]: v } }, 'Saved'), del: x => { if (confirm('Delete this row?')) void send({ action: 'delete', key: key(x) }, 'Row deleted') }, add: async v => { if (await send({ action: 'insert', values: v }, 'Row added')) setAdding(false) } }
  const runSql = async () => { if (!q.trim() || busy) return; setBusy(true); const r = await act(() => api<Res>(`/services/${s.id}/sql`, 'POST', { query: q }), 'Query executed'); if (r) { setRes(r); void reload(); void rows.reload() } setBusy(false) }
  return <div className="data"><nav aria-label="Tables"><button type="button" aria-current={!t} onClick={() => setT(null)}><Play size={14} />SQL query</button><h4>Tables</h4>{error && <p className="danger-text">{error}</p>}{data?.map(x => <button type="button" key={`${x.schema}.${x.name}`} aria-current={t?.name === x.name && t.schema === x.schema} onClick={() => { setT(x); setOff(0); setAdding(false) }}>{x.schema !== 'public' && s.icon === 'postgres' ? `${x.schema}.` : ''}{x.name}</button>)}{data && !data.length && <p className="dim">No tables yet</p>}</nav>
    <div>{t ? <><div className="data-bar"><b>{t.name}</b>{rows.data && <span className="dim">{rows.data.keys?.length ? 'Double-click a cell to edit it.' : 'Read-only: this table has no primary key.'}</span>}<span className="right" /><Btn onClick={() => setAdding(true)}><Plus size={14} />Row</Btn><Btn disabled={!off} onClick={() => setOff(off - 100)}>Previous</Btn><Btn disabled={(rows.data?.rows.length ?? 0) < 100} onClick={() => setOff(off + 100)}>Next</Btn></div>{rows.data ? <Grid key={`${t.schema}.${t.name}.${off}`} r={rows.data} edit={edit} /> : <p className="dim pad">{rows.error || 'Loading…'}</p>}</> : <><textarea className="input mono" rows={6} aria-label="SQL" placeholder="SELECT now();" spellCheck={false} value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void runSql() }} /><div className="data-bar"><span className="dim">Ctrl+Enter to run. Up to 500 rows.</span><span className="right" /><Btn kind="primary" disabled={busy} onClick={runSql}><Play size={14} />Run</Btn></div>{res && <Grid r={res} />}</>}</div></div>
}

/* ---------- Bucket ---------- */
export function Files({ s }: P) {
  const [path, setPath] = useState(''), { data, error, reload } = usePoll<{ name: string; dir: boolean; size: number; modified: string }[]>(s.status === 'ACTIVE' ? `/services/${s.id}/files?path=${encodeURIComponent(path)}` : null), [busy, setBusy] = useState(false), inp = useRef<HTMLInputElement>(null)
  const url = (n: string, one?: boolean) => `/services/${s.id}/file${one ? '' : 's'}?path=${encodeURIComponent(path + n)}`
  const up = async (l: FileList | null) => { if (!l) return; setBusy(true); for (const f of l) await act(async () => { const r = await fetch(`/api${url(f.name)}&type=${encodeURIComponent(f.type)}`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: f }); if (!r.ok) throw new Error((await r.json()).error) }, `${f.name} uploaded`); setBusy(false); void reload() }
  if (s.status !== 'ACTIVE') return <div className="empty"><p>Deploy the bucket to upload files</p></div>
  return <div className="body" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void up(e.dataTransfer.files) }}><div className="var-head"><h3 className="crumbs"><button type="button" onClick={() => setPath('')}>{s.config.vars.BUCKET}</button>{path.split('/').filter(Boolean).map((x, i, a) => <button type="button" key={i} onClick={() => setPath(a.slice(0, i + 1).join('/') + '/')}>/ {x}</button>)}</h3><span className="right" /><input ref={inp} type="file" multiple hidden onChange={e => { void up(e.target.files).then(() => { e.target.value = '' }) }} /><Btn kind="accent" disabled={busy} onClick={() => inp.current?.click()}><Upload size={15} />{busy ? 'Uploading…' : 'Upload'}</Btn></div>
    {error && <p className="danger-text">{error}</p>}<div className="vars">{data?.map(f => <div className="var file" key={f.name}>{f.dir ? <Folder size={16} /> : <FileIcon size={16} className="dim" />}{f.dir ? <button type="button" onClick={() => setPath(`${path}${f.name}/`)}>{f.name}</button> : <a href={`/api${url(f.name, true)}`}>{f.name}</a>}<span className="dim">{f.dir ? '' : bytes(f.size)}</span><Btn kind="icon" aria-label={`Delete ${f.name}`} onClick={() => { if (confirm(`Delete ${f.name}?`)) void act(async () => { await api(url(f.name), 'DELETE'); await reload() }, 'Deleted') }}><Trash2 size={15} /></Btn></div>)}</div>{data && !data.length && <div className="empty"><p>This folder is empty</p><span className="dim">Drop files here or use Upload.</span></div>}</div>
}
export function Credentials({ s }: P) {
  const { data } = usePoll<Record<string, string>>(`/services/${s.id}/resolved`), [show, setShow] = useState(false)
  return <div className="body"><p className="dim">S3-compatible credentials. Services in this environment can use the private endpoint; from outside use the public one, with path-style addressing.</p><div className="vars">{[['Bucket', 'BUCKET'], ['Private endpoint', 'ENDPOINT'], ['Public endpoint', 'PUBLIC_ENDPOINT'], ['Region', 'AWS_REGION'], ['Access key', 'AWS_ACCESS_KEY_ID'], ['Secret key', 'AWS_SECRET_ACCESS_KEY']].map(([l, k]) => <div className="var" key={k}><Braces size={15} className="dim" /><span>{l}</span><code className="val">{k.includes('SECRET') && !show ? '*******' : data?.[k]}</code>{k.includes('SECRET') && <Btn kind="icon" aria-label="Show secret key" onClick={() => setShow(!show)}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</Btn>}<CopyBtn text={data?.[k] ?? ''} /></div>)}</div></div>
}
