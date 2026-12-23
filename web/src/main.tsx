import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Plus, Sparkles } from 'lucide-react'
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
import './style.css'
import { act, api, go, usePath, usePoll, useToasts, type ServerInfo } from './api.ts'
import { Art } from './art.tsx'
import { Avatar, Btn, Icon, Item, Logo, Menu, Modal } from './ui.tsx'
import { Account } from './Server.tsx'
import { Agent } from './Agent.tsx'
import { Import } from './Import.tsx'
import { Palette } from './Palette.tsx'
import { Project, type ProjectInfo } from './Project.tsx'

function Login({ setup, done }: { setup: boolean; done: () => void }) {
  const [err, setErr] = useState(''), [busy, setBusy] = useState(false), [code, setCode] = useState(false)
  return <main className="frame full"><Art /><form className="login" onSubmit={async e => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); setBusy(true); setErr(''); try { await api(setup ? '/setup' : '/login', 'POST', f); done() } catch (x) { if ((x as any).needCode) { if (code) setErr((x as Error).message); setCode(true) } else setErr((x as Error).message) } setBusy(false) }}>
    <Logo size={44} /><h1>{setup ? 'Create your account' : 'Sign in to Andén'}</h1>{setup && <label className="lbl">Setup code<input className="input mono" name="code" required autoFocus autoComplete="off" /><small className="dim">It is printed in the server log.</small></label>}<label className="lbl">Username<input className="input" name="name" required autoFocus={!setup} autoComplete="username" /></label><label className="lbl">Password<input className="input" name="password" type="password" required minLength={setup ? 10 : 1} autoComplete={setup ? 'new-password' : 'current-password'} />{setup && <small className="dim">At least 10 characters.</small>}</label>{code && <label className="lbl">Authentication code<input className="input mono" name="code" required autoFocus autoComplete="one-time-code" /><small className="dim">From your authenticator app, or a recovery code.</small></label>}{err && <p className="danger-text" role="alert">{err}</p>}<Btn kind="primary" type="submit" disabled={busy}>{setup ? 'Create account' : 'Sign in'}</Btn></form></main>
}
function Dashboard({ projects }: { projects: ProjectInfo[] }) {
  return <main className="frame"><div className="page wide"><div className="page-h"><h1>Projects</h1><Btn kind="primary" onClick={() => go('/new')}><Plus size={16} />New</Btn></div><div className="projs">{projects.map(p => { const on = p.services.filter(s => ['ACTIVE', 'SLEEPING', 'COMPLETED'].includes(s.status)).length; return <button type="button" key={p.id} onClick={() => go(`/project/${p.id}/${p.envs[0].id}`)}><b>{p.name}</b><span className="icons">{p.services.slice(0, 6).map((s, i) => <span key={i} title={s.name}><Icon name={s.icon} size={22} mono={s.icon === 'github'} /></span>)}</span><small><span className={`dot ${p.services.length && on === p.services.length ? 'ok' : on ? 'warn' : ''}`} />{p.envs[0].name} · {on}/{p.services.length} service{p.services.length === 1 ? '' : 's'} online</small></button> })}</div></div></main>
}
function App() {
  const ses = usePoll<{ user: string | null; setup: boolean }>('/session'), user = ses.data?.user ?? null, path = usePath(), toasts = useToasts()
  const list = usePoll<ProjectInfo[]>(user ? '/projects' : null, 5000), server = usePoll<ServerInfo>(user ? '/server' : null), [newEnv, setNewEnv] = useState(false), [chat, setChat] = useState(false), [asked, setAsked] = useState<string | null>(null)
  const reSes = ses.reload
  useEffect(() => { const f = (e: Event) => { setAsked((e as CustomEvent<string>).detail); setChat(true) }; window.addEventListener('ask-claude', f); return () => window.removeEventListener('ask-claude', f) }, [])
  useEffect(() => { const f = () => void reSes(); window.addEventListener('signed-out', f); return () => window.removeEventListener('signed-out', f) }, [reSes])
  const [, a, pid, eid, ...rest] = path.split('/'), p = a === 'project' ? list.data?.find(x => x.id === pid) : undefined, env = p?.envs.find(e => e.id === eid) ?? p?.envs[0]
  const refresh = useCallback(async () => { await list.reload() }, [list.reload])
  const t = <div className="toasts" aria-live="polite">{toasts.map(x => <div key={x.id} className={x.bad ? 'bad' : ''}>{x.text}</div>)}</div>
  if (!ses.data) return <p className="dim pad">{ses.error || 'Loading…'}</p>
  if (!user) return <><Login setup={ses.data.setup} done={() => void reSes()} />{t}</>
  if (!list.data || !server.data) return <p className="dim pad">{list.error || server.error || 'Loading…'}</p>
  const isNew = a === 'new' || (!a && !list.data.length)
  return <><header className="topbar"><button type="button" aria-label="Projects" onClick={() => go('/')}><Logo /></button><i className="sep" /><Avatar name={user} size={20} />
    <Menu align="left" label="Switch project" trigger={<b>{p?.name ?? (isNew ? 'New project' : a === 'settings' ? 'Server' : a === 'import' ? 'Import' : 'Projects')}</b>}>{list.data.map(x => <Item key={x.id} onClick={() => go(`/project/${x.id}/${x.envs[0].id}`)}>{x.name}</Item>)}<Item onClick={() => go('/new')}><Plus size={14} />New project</Item></Menu>
    {p && env && <><i className="slash">/</i><Menu align="left" label="Switch environment" trigger={<b>{env.name}</b>}>{p.envs.map(e => <Item key={e.id} onClick={() => go(`/project/${p.id}/${e.id}`)}>{e.name}</Item>)}<Item onClick={() => setNewEnv(true)}><Plus size={14} />New environment</Item></Menu></>}
    <span className="right" /><button type="button" className="btn ghost ai" aria-expanded={chat} onClick={() => setChat(!chat)}><Sparkles size={15} /><span>Claude</span></button><Menu label="Account" trigger={<Avatar name={user} />}><Item onClick={() => go('/settings')}>Server settings</Item><Item onClick={() => act(async () => { await api('/logout', 'POST'); await reSes() })}>Sign out</Item></Menu></header>
    {isNew ? <main className="frame new-p"><Art /><Palette server={server.data} onCreate={async (create, deploy) => { const r = await api('/projects', 'POST', { create, deploy }); await refresh(); go(`/project/${r.id}/${r.env}${r.created.length === 1 ? `/service/${r.created[0]}` : ''}`) }} /></main>
      : a === 'settings' ? <Account server={server.data} reload={server.reload} /> : a === 'import' ? <Import refresh={refresh} /> : p && env ? <Project key={env.id} p={p} envId={env.id} view={rest.join('/')} server={server.data} refresh={refresh} /> : a ? <main className="frame"><div className="empty"><p>Project not found</p><Btn onClick={() => go('/')}>Back to projects</Btn></div></main> : <Dashboard projects={list.data} />}
    {chat && <Agent asked={asked} onAsked={() => setAsked(null)} env={env?.id} service={rest[0] === 'service' ? rest[1] : undefined} onClose={() => setChat(false)} changed={() => void refresh()} />}
    {newEnv && p && env && <Modal title="New environment" onClose={() => setNewEnv(false)}><form onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget); void act(async () => { const r = await api(`/projects/${p.id}/envs`, 'POST', { name: f.get('name'), from: f.get('copy') ? env.id : null }); await refresh(); setNewEnv(false); go(`/project/${p.id}/${r.id}`) }) }}><label className="lbl">Name<input className="input" name="name" required autoFocus placeholder="staging" /></label><label className="check"><input type="checkbox" name="copy" defaultChecked />Copy services and variables from {env.name} (data is not copied)</label><footer><Btn onClick={() => setNewEnv(false)}>Cancel</Btn><Btn kind="primary" type="submit">Create</Btn></footer></form></Modal>}{t}</>
}
createRoot(document.getElementById('root')!).render(<App />)
