import { DatabaseSync } from 'node:sqlite'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DATA } from './config.ts'
import { baseConfig } from './model.ts'
import type { Config, Deployment, Env, Project, RepoFile, Service } from './types.ts'

fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true, mode: 0o700 })

const keyFile = path.join(DATA, 'secret.key')
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 })
const key = fs.readFileSync(keyFile)

export function encrypt(text: string): string {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}
export function decrypt(data: string): string {
  const b = Buffer.from(data, 'base64')
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}

const db = new DatabaseSync(path.join(DATA, 'anden.db'))
db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS envs(n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, shared TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS services(id TEXT PRIMARY KEY, env_id TEXT NOT NULL REFERENCES envs(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, icon TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, config TEXT NOT NULL, deployed TEXT, token TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS deployments(id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, status TEXT NOT NULL, message TEXT NOT NULL, via TEXT NOT NULL, sha TEXT, author TEXT, image TEXT, containers TEXT NOT NULL DEFAULT '[]', port INTEGER, config TEXT NOT NULL, error TEXT, created INTEGER NOT NULL, finished INTEGER);
CREATE INDEX IF NOT EXISTS dep_service ON deployments(service_id, created);
CREATE TABLE IF NOT EXISTS metrics(service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, ts INTEGER NOT NULL, cpu REAL, mem REAL, rx REAL, tx REAL, disk REAL);
CREATE TABLE IF NOT EXISTS api_tokens(id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT UNIQUE NOT NULL, write INTEGER NOT NULL, created INTEGER NOT NULL, used INTEGER);
CREATE INDEX IF NOT EXISTS met ON metrics(service_id, ts);
`)

if (!(db.prepare('PRAGMA table_info(users)').all() as any[]).some(c => c.name === 'totp')) db.exec('ALTER TABLE users ADD COLUMN totp TEXT; ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0; ALTER TABLE users ADD COLUMN codes TEXT')

const addColumn = (t: string, c: string, def: string) => { if (!(db.prepare(`PRAGMA table_info(${t})`).all() as any[]).some(x => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`) }
addColumn('services', 'grp', 'TEXT'); addColumn('envs', 'pr', 'TEXT'); addColumn('projects', 'previews', 'TEXT'); addColumn('deployments', 'repo_file', 'TEXT')

type P = string | number | null
export const all = (sql: string, ...p: P[]) => db.prepare(sql).all(...p) as any[]
export const get = (sql: string, ...p: P[]) => db.prepare(sql).get(...p) as any
export const run = (sql: string, ...p: P[]) => db.prepare(sql).run(...p)
export function tx<T>(fn: () => T): T {
  db.exec('BEGIN')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
export const newId = () => crypto.randomBytes(6).toString('hex')

export const setting = (k: string): string | null => {
  const r = get('SELECT value FROM settings WHERE key=?', k)
  return r ? decrypt(r.value) : null
}
export const setSetting = (k: string, v: string | null) =>
  v === null ? run('DELETE FROM settings WHERE key=?', k)
    : run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', k, encrypt(v))

const toEnv = (r: any): Env => ({ ...r, shared: JSON.parse(decrypt(r.shared)), pr: r.pr ? JSON.parse(r.pr) : null })
/** Completa los campos que no existían cuando se guardó. */
const cfg = (t: string): Config => { const c = JSON.parse(decrypt(t)); return { ...baseConfig(c.source), ...c } }
const toProject = (r: any): Project => ({ ...r, previews: { on: false, skip: [], ...JSON.parse(r.previews ?? '{}') } })
const toService = (r: any): Service => ({ ...r, config: cfg(r.config), deployed: r.deployed ? cfg(r.deployed) : null })
const toDep = ({ repo_file, ...r }: any): Deployment => { const base = cfg(r.config), repoFile: RepoFile | null = repo_file ? JSON.parse(repo_file) : null; return { ...r, containers: JSON.parse(r.containers), base, repoFile, config: { ...base, ...repoFile?.patch } } }

export const projects = (): Project[] => all('SELECT * FROM projects ORDER BY created DESC').map(toProject)
export const project = (id: string): Project | undefined => { const r = get('SELECT * FROM projects WHERE id=?', id); return r && toProject(r) }
export const insertProject = (id: string, name: string) => run('INSERT INTO projects(id,name,created) VALUES(?,?,?)', id, name, Date.now())
export const savePreviews = (id: string, p: Project['previews']) => run('UPDATE projects SET previews=? WHERE id=?', JSON.stringify(p), id)
export const saveShared = (id: string, v: Record<string, string>) => run('UPDATE envs SET shared=? WHERE id=?', encrypt(JSON.stringify(v)), id)
export const envs = (pid: string): Env[] => all('SELECT * FROM envs WHERE project_id=? ORDER BY n', pid).map(toEnv)
export const env = (id: string): Env | undefined => { const r = get('SELECT * FROM envs WHERE id=?', id); return r && toEnv(r) }
export const services = (eid: string): Service[] => all('SELECT * FROM services WHERE env_id=? ORDER BY created, rowid', eid).map(toService)
export const allServices = (): Service[] => all('SELECT * FROM services').map(toService)
export const service = (id: string): Service | undefined => { const r = get('SELECT * FROM services WHERE id=?', id); return r && toService(r) }
export const deployments = (sid: string, limit = 50): Deployment[] => all('SELECT * FROM deployments WHERE service_id=? ORDER BY created DESC, rowid DESC LIMIT ?', sid, limit).map(toDep)
export const deployment = (id: string): Deployment | undefined => { const r = get('SELECT * FROM deployments WHERE id=?', id); return r && toDep(r) }
/** El deployment que está (o debería estar) corriendo. */
export const liveDeployment = (sid: string): Deployment | undefined => {
  const r = get("SELECT * FROM deployments WHERE service_id=? AND status IN ('ACTIVE','SLEEPING','CRASHED','COMPLETED') ORDER BY created DESC, rowid DESC LIMIT 1", sid)
  return r && toDep(r)
}

export function insertEnv(projectId: string, name: string, shared: Record<string, string> = {}, pr: Env['pr'] = null): string {
  const id = newId()
  run('INSERT INTO envs(id,project_id,name,shared,pr) VALUES(?,?,?,?,?)', id, projectId, name, encrypt(JSON.stringify(shared)), pr && JSON.stringify(pr))
  return id
}
export function insertService(s: { env_id: string; name: string; kind: string; icon: string; x: number; y: number; config: Config; grp?: string | null }): string {
  const id = newId()
  run('INSERT INTO services(id,env_id,name,kind,icon,x,y,config,token,created,grp) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, s.env_id, s.name, s.kind, s.icon, s.x, s.y, encrypt(JSON.stringify(s.config)), crypto.randomBytes(24).toString('hex'), Date.now(), s.grp ?? null)
  return id
}
export const saveConfig = (id: string, c: Config) => run('UPDATE services SET config=? WHERE id=?', encrypt(JSON.stringify(c)), id)
export const saveDeployed = (id: string, c: Config) => run('UPDATE services SET deployed=? WHERE id=?', encrypt(JSON.stringify(c)), id)
export function insertDeployment(sid: string, config: Config, message: string, via: string): string {
  const id = newId()
  run("INSERT INTO deployments(id,service_id,status,message,via,config,created) VALUES(?,?,'QUEUED',?,?,?,?)", id, sid, message, via, encrypt(JSON.stringify(config)), Date.now())
  return id
}
/** El último deploy que leyó el repositorio; los que reutilizan una imagen no lo vuelven a leer. */
export const repoFile = (sid: string): RepoFile | null => { const r = get('SELECT repo_file FROM deployments WHERE service_id=? AND repo_file IS NOT NULL ORDER BY created DESC, rowid DESC LIMIT 1', sid) as any; return r ? JSON.parse(r.repo_file) : null }
export const saveRepoFile = (id: string, f: RepoFile | null) => run('UPDATE deployments SET repo_file=? WHERE id=?', JSON.stringify(f), id)
export function patchDeployment(id: string, p: Partial<Record<'status' | 'message' | 'sha' | 'author' | 'image' | 'error' | 'port' | 'finished', string | number | null>> & { containers?: string[] }) {
  for (const [k, v] of Object.entries(p)) run(`UPDATE deployments SET ${k}=? WHERE id=?`, Array.isArray(v) ? JSON.stringify(v) : v as P, id)
}
