import { useEffect, useState } from 'react'
import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react'
import { act, api, go } from './api.ts'
import { Btn, Icon } from './ui.tsx'

interface Item { id: string; name: string; workspace: string; envs: { id: string; name: string }[] }
interface Job { id: string; log: string[]; warnings: string[]; done: boolean; error: string | null; project: string | null; env: string | null }
export function Import({ refresh }: { refresh: () => Promise<void> }) {
  const [token, setToken] = useState(''), [list, setList] = useState<Item[] | null>(null), [pick, setPick] = useState(''), [data, setData] = useState(true), [busy, setBusy] = useState(false), [job, setJob] = useState<Job | null>(null)
  const id = job?.id, done = job?.done
  useEffect(() => { if (!id || done) return; const t = setInterval(() => void api<Job>(`/railway/jobs/${id}`).then(j => { setJob(j); if (j.done) void refresh() }, () => {}), 1200); return () => clearInterval(t) }, [id, done, refresh])
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true)
    await act(async () => {
      if (!list) { const l = await api<Item[]>('/railway/projects', 'POST', { token }); if (!l.length) throw new Error('This token cannot see any project'); setList(l); setPick(`${l[0].id}/${l[0].envs[0]?.id}`); return }
      const [project, env] = pick.split('/'), r = await api('/railway/import', 'POST', { token, project, env, data }); setJob({ id: r.id, log: [], warnings: [], done: false, error: null, project: null, env: null })
    }); setBusy(false)
  }
  return <main className="frame"><div className="page"><h1><Icon name="railway" size={26} mono /> Import from Railway</h1>
    {job ? <section className="block"><h2>{!job.done ? 'Importing' : job.error ? 'The import failed' : 'Import finished'}</h2>
      <ul className="steps">{job.log.map((l, i) => <li key={i}>{!job.done && i === job.log.length - 1 ? <LoaderCircle size={16} className="spin" /> : <CircleCheck size={16} className="c-green" />}{l}</li>)}</ul>{job.error && <p className="danger-text">{job.error}</p>}
      {!!job.warnings.length && <><h3>To review</h3><ul className="steps">{job.warnings.map((w, i) => <li key={i}><CircleAlert size={16} className="c-yellow" />{w}</li>)}</ul></>}
      {job.done && <><p className="dim">Your services are ready but not running yet, so they do not run twice while Railway is still on. Review them and press Deploy.</p><div className="btns">{job.project && <Btn kind="primary" onClick={() => go(`/project/${job.project}/${job.env}`)}>Open project</Btn>}<Btn onClick={() => setJob(null)}>Import another</Btn></div></>}</section>
      : <section className="block"><form onSubmit={submit}><p className="dim">Copies services, variables and settings from one environment. Railway is only read, never changed. Create a token at <a href="https://railway.com/account/tokens" target="_blank" rel="noreferrer">railway.com/account/tokens</a>; it is not stored here, and you can delete it afterwards.</p>
        <label className="lbl">Railway token<input className="input mono" type="password" required autoFocus autoComplete="off" value={token} disabled={!!list} onChange={e => setToken(e.target.value)} /></label>
        {list && <><label className="lbl">Project and environment<select className="input" value={pick} onChange={e => setPick(e.target.value)}>{list.flatMap(p => p.envs.map(e => <option key={e.id} value={`${p.id}/${e.id}`}>{p.name} / {e.name}{p.workspace && ` (${p.workspace})`}</option>))}</select></label><label className="check"><input type="checkbox" checked={data} onChange={e => setData(e.target.checked)} />Copy Postgres data (the database needs public networking on Railway)</label></>}
        <div className="btns">{list && <Btn onClick={() => { setList(null); setToken('') }}>Use another token</Btn>}<Btn kind="primary" type="submit" disabled={busy}>{busy ? 'Connecting…' : list ? 'Import' : 'Continue'}</Btn></div></form></section>}
  </div></main>
}
