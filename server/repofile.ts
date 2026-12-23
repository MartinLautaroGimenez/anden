/** Lee railway.json o railway.toml del repositorio. Como en Railway, lo que dice el archivo manda sobre el panel en ese deploy. */
import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'smol-toml'
import { applyPatch } from './model.ts'
import type { Config, RepoFile } from './types.ts'

const LABEL: Partial<Record<keyof Config, string>> = { start: 'Start Command', build: 'Build Command', preDeploy: 'Pre-deploy Command', builder: 'Builder', watch: 'Watch Paths', replicas: 'Replicas', cpu: 'CPU limit', memMb: 'Memory limit', cron: 'Cron Schedule', healthPath: 'Healthcheck Path', healthTimeout: 'Healthcheck Timeout', restart: 'Restart Policy', sleep: 'Sleep when idle' }
/** Ajustes sin efecto en un solo servidor, o que no cambian el resultado. */
const QUIET = new Set(['$schema', 'nixpacksVersion', 'railpackVersion', 'buildEnvironment', 'runtime', 'region', 'ipv6EgressEnabled', 'overlapSeconds', 'drainingSeconds'])
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x)

/** Archivo dentro del repositorio; un enlace que apunte afuera se rechaza. */
export function inRepo(root: string, dirs: string[], name: string): string | null {
  const real = fs.realpathSync(root)
  for (const d of dirs) {
    const f = path.join(real, d, name); if (!fs.existsSync(f)) continue
    const r = fs.realpathSync(f); if (!r.startsWith(real + path.sep)) throw new Error(`${name} points outside the repository`)
    if (fs.statSync(r).isFile()) return r
  }
  return null
}
export function readRepoFile(root: string, cur: Config, env: { name: string; pr: unknown }): { config: Config; file: RepoFile; dockerfile: string | null } | null {
  // Primero la carpeta del servicio y después la raíz, que es donde lo busca Railway.
  const dirs = [...new Set([cur.rootDir, ''])], hit = dirs.flatMap(d => ['railway.json', 'railway.toml'].map(n => ({ n, f: inRepo(root, [d], n) }))).find(x => x.f)
  if (!hit) return null
  const fail = (m: string): never => { throw new Error(`${hit.n}: ${m}`) }
  if (fs.statSync(hit.f!).size > 200_000) fail('the file is too large')
  let raw: any; try { const t = fs.readFileSync(hit.f!, 'utf8').replace(/^\uFEFF/, ''); raw = hit.n.endsWith('.json') ? JSON.parse(t) : parse(t) } catch (e: any) { fail(`it could not be read. ${String(e.message).split('\n')[0]}`) }
  if (!isObj(raw)) fail('it must contain an object')
  const envs = isObj(raw.environments) ? raw.environments : {}, over = Object.hasOwn(envs, env.name) ? envs[env.name] : env.pr ? envs.pr : null
  const merge = (k: 'build' | 'deploy') => { const b = { ...(isObj(raw[k]) ? raw[k] : {}) }; if (isObj(over?.[k])) for (const [n, v] of Object.entries(over[k])) if (v !== null) b[n] = v; return b }
  const p: Record<string, unknown> = {}, ignored: string[] = [], text = (v: unknown, k: string) => typeof v === 'string' ? v : fail(`${k} must be text`)
  let dockerfile: string | null = null
  for (const [k, v] of Object.entries({ ...merge('build'), ...merge('deploy') })) if (v !== null && v !== undefined) switch (k) {
    case 'startCommand': p.start = text(v, k); break
    case 'buildCommand': p.build = text(v, k); break
    case 'preDeployCommand': p.preDeploy = Array.isArray(v) ? v.map(x => text(x, k)).join(' && ') : text(v, k); break
    // Nixpacks y los buildpacks no están: se deja el constructor del panel, que cubre los mismos lenguajes.
    case 'builder': if (v === 'DOCKERFILE') p.builder = 'dockerfile'; else if (v === 'RAILPACK') p.builder = 'railpack'; break
    case 'dockerfilePath': dockerfile = text(v, k); break
    case 'watchPatterns': p.watch = v; break
    case 'numReplicas': p.replicas = v; break
    case 'cronSchedule': p.cron = text(v, k); break
    case 'healthcheckPath': { const h = text(v, k); p.healthPath = h && !h.startsWith('/') ? `/${h}` : h; break }
    case 'healthcheckTimeout': p.healthTimeout = typeof v === 'number' ? Math.min(3600, Math.max(5, Math.round(v))) : v; break
    case 'restartPolicyType': p.restart = ({ ALWAYS: 'always', NEVER: 'no', ON_FAILURE: 'on-failure' } as any)[v as string] ?? fail(`unknown restartPolicyType "${v}"`); break
    case 'sleepApplication': p.sleep = v ? cur.sleep || 10 : 0; break
    case 'limitOverride': { const c = (v as any)?.containers; if (c?.cpu) p.cpu = c.cpu; if (c?.memoryBytes) p.memMb = Math.round(c.memoryBytes / 1048576); break }
    case 'requiredMountPath': if (!cur.volumes.some(x => x.mount === v)) fail(`this service needs a volume mounted at ${v}. Add it in Settings → Volumes.`); break
    default: if (!QUIET.has(k)) ignored.push(k)
  }
  if (dockerfile && p.builder !== 'railpack') p.builder = 'dockerfile'
  let config: Config; try { config = applyPatch(cur, p) } catch (e: any) { return fail(e.message) }
  const set = Object.fromEntries(Object.keys(p).map(k => [LABEL[k as keyof Config]!, String(config[k as keyof Config])])); if (dockerfile) set.Dockerfile = dockerfile
  return { config, file: { name: hit.n, patch: Object.fromEntries(Object.keys(p).map(k => [k, config[k as keyof Config]])), set, ignored }, dockerfile }
}
