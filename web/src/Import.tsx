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
      if (!list) { const l = await api<Item[]>('/railway/projects', 'POST', { token }); if (!l.length) throw new Error('Este token no puede ver ningún proyecto'); setList(l); setPick(`${l[0].id}/${l[0].envs[0]?.id}`); return }
      const [project, env] = pick.split('/'), r = await api('/railway/import', 'POST', { token, project, env, data }); setJob({ id: r.id, log: [], warnings: [], done: false, error: null, project: null, env: null })
    }); setBusy(false)
  }
  return <main className="frame"><div className="page"><h1><Icon name="railway" size={26} mono /> Importar desde Railway</h1>
    {job ? <section className="block"><h2>{!job.done ? 'Importando' : job.error ? 'La importación falló' : 'Importación terminada'}</h2>
      <ul className="steps">{job.log.map((l, i) => <li key={i}>{!job.done && i === job.log.length - 1 ? <LoaderCircle size="1rem" className="spin" /> : <CircleCheck size="1rem" className="c-green" />}{l}</li>)}</ul>{job.error && <p className="danger-text">{job.error}</p>}
      {!!job.warnings.length && <><h3>Para revisar</h3><ul className="steps">{job.warnings.map((w, i) => <li key={i}><CircleAlert size="1rem" className="c-yellow" />{w}</li>)}</ul></>}
      {job.done && <><p className="dim">Tus servicios están listos pero todavía no corren, para que nada funcione dos veces mientras Railway sigue encendido. Revisalos y tocá Desplegar.</p><div className="btns">{job.project && <Btn kind="primary" onClick={() => go(`/project/${job.project}/${job.env}`)}>Abrir proyecto</Btn>}<Btn onClick={() => setJob(null)}>Importar otro</Btn></div></>}</section>
      : <section className="block"><form onSubmit={submit}><p className="dim">Copia servicios, variables y ajustes de un entorno. Railway sólo se lee, nunca se modifica. Creá un token en <a href="https://railway.com/account/tokens" target="_blank" rel="noreferrer">railway.com/account/tokens</a>; no se guarda acá y después lo podés borrar.</p>
        <label className="lbl">Token de Railway<input className="input mono" type="password" required autoFocus autoComplete="off" value={token} disabled={!!list} onChange={e => setToken(e.target.value)} /></label>
        {list && <><label className="lbl">Proyecto y entorno<select className="input" value={pick} onChange={e => setPick(e.target.value)}>{list.flatMap(p => p.envs.map(e => <option key={e.id} value={`${p.id}/${e.id}`}>{p.name} / {e.name}{p.workspace && ` (${p.workspace})`}</option>))}</select></label><label className="check"><input type="checkbox" checked={data} onChange={e => setData(e.target.checked)} />Copiar los datos de Postgres (la base necesita la red pública activada en Railway)</label></>}
        <div className="btns">{list && <Btn onClick={() => { setList(null); setToken('') }}>Usar otro token</Btn>}<Btn kind="primary" type="submit" disabled={busy}>{busy ? 'Conectando…' : list ? 'Importar' : 'Continuar'}</Btn></div></form></section>}
  </div></main>
}
