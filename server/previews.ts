/** Un entorno temporal por cada pull request abierto. Sólo ramas del mismo repo: un fork podría leer las variables. */
import * as db from './db.ts'
import * as engine from './engine.ts'
import { gh } from './github.ts'
import { copyEnv } from './create.ts'
import { slug } from './model.ts'
import { PUBLIC_PORT, PUBLIC_SCHEME } from './config.ts'
import type { Env, Project } from './types.ts'

const MAX = 10
const nameOf = (repo: string) => /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/.exec(repo)?.[1]
let chain: Promise<void> = Promise.resolve()
export const tick = () => chain = chain.then(async () => { for (const p of db.projects()) if (p.previews.on) await sync(p).catch(e => console.warn(`previews ${p.name}: ${e.message}`)) })
async function sync(p: Project) {
  const envs = db.envs(p.id), base = envs.find(e => !e.pr); if (!base) return
  const repos = [...new Set(db.services(base.id).flatMap(s => s.deployed?.source.type === 'repo' ? nameOf(s.deployed.source.repo) ?? [] : []))]
  for (const repo of repos) {
    const open = (await gh(`/repos/${repo}/pulls?state=open&per_page=100`) as any[]).filter(x => x.head.repo?.full_name?.toLowerCase() === repo.toLowerCase())
    for (const e of envs) if (e.pr?.repo === repo && !open.some(x => x.number === e.pr!.number)) await engine.destroyEnv(e)
    for (const x of open) {
      const mine = db.envs(p.id).filter(e => e.pr)
      if (mine.length >= MAX || mine.some(e => e.pr!.repo === repo && e.pr!.number === x.number) || p.previews.skip.includes(`${repo}#${x.number}`)) continue
      await create(p, base, repo, x.number, x.head.ref)
    }
  }
}
async function create(p: Project, base: Env, repo: string, number: number, branch: string) {
  const used = new Set(db.envs(p.id).map(e => slug(e.name))), name = [`pr-${number}`, `pr-${number}-${slug(repo.split('/')[1])}`].find(n => !used.has(slug(n)))
  if (!name) return
  const id = copyEnv(base, name, { pr: { repo, number }, map: s => {
    const c = s.deployed; if (!c || c.cron) return null
    return { ...c, tcp: null, ...(c.source.type === 'repo' && nameOf(c.source.repo) === repo ? { source: { ...c.source, branch }, autoDeploy: true } : { autoDeploy: false }) }
  } })
  engine.deployEnv(id)
  const urls = db.services(id).filter(s => s.config.source.type === 'repo' && s.config.domains[0]).map(s => `- **${s.name}**: ${PUBLIC_SCHEME}://${s.config.domains[0]}${PUBLIC_PORT}`)
  if (urls.length) await gh(`/repos/${repo}/issues/${number}/comments`, { method: 'POST', body: JSON.stringify({ body: `Preview environment \`${name}\`\n\n${urls.join('\n')}\n\nIt is updated on every push and deleted when this pull request is closed.` }) }).catch(e => console.warn('preview comment', e.message))
}
/** Si se borra a mano, no se vuelve a crear mientras el PR siga abierto. */
export function dismiss(e: Env) { const p = db.project(e.project_id); if (p && e.pr) db.savePreviews(p.id, { ...p.previews, skip: [...p.previews.skip, `${e.pr.repo}#${e.pr.number}`].slice(-200) }) }
