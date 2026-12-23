import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DATA, PREFIX } from './config.ts'
import * as db from './db.ts'
import { docker, edgeName, ignore, volName } from './docker.ts'
import * as s3 from './s3.ts'
import { notify } from './alerts.ts'
import { bad, slug } from './model.ts'
import type { Service } from './types.ts'

db.run(`CREATE TABLE IF NOT EXISTS backups(id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE, format TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, error TEXT, size INTEGER, remote TEXT, created INTEGER NOT NULL, finished INTEGER)`)
db.run("UPDATE backups SET status='FAILED', error='Interrumpido por un reinicio del panel' WHERE status='RUNNING'")
export interface BackupRow { id: string; service_id: string; format: string; reason: string; status: string; error: string | null; size: number | null; remote: string | null; created: number; finished: number | null }
export interface Settings { enabled: boolean; hour: number; keep: number; s3: s3.S3 | null }
export const settings = (): Settings => ({ enabled: true, hour: 6, keep: 7, s3: null, ...JSON.parse(db.setting('backups') ?? '{}') })
const dir = path.join(DATA, 'backups')
fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
export const file = (id: string) => path.join(dir, `${id}.bak`)
export const list = (sid: string): BackupRow[] => db.all('SELECT * FROM backups WHERE service_id=? ORDER BY created DESC', sid)
export const one = (id: string): BackupRow | undefined => db.get('SELECT * FROM backups WHERE id=?', id)
const EXT: Record<string, string> = { postgres: 'dump', mysql: 'sql', mongo: 'archive.gz', volume: 'tar.gz' }
export const fileName = (s: Service, b: BackupRow) => `${slug(s.name)}-${new Date(b.created).toISOString().slice(0, 16).replace(/[T:]/g, '-')}.${EXT[b.format]}`

/** El CLI maneja bien la contrapresión y los códigos de salida con dumps grandes. */
async function run(args: string[], io: { out?: Writable; in?: Readable }) {
  const p = spawn('docker', args, { stdio: [io.in ? 'pipe' : 'ignore', io.out ? 'pipe' : 'ignore', 'pipe'] })
  let err = ''; p.stderr!.on('data', d => { err = (err + d).slice(-2000) })
  const code = new Promise<number>((ok, no) => { p.on('close', c => ok(c ?? 1)); p.on('error', no) })
  const pipes = [io.out && pipeline(p.stdout!, io.out), io.in && pipeline(io.in, p.stdin!).catch(e => { if (e.code !== 'EPIPE') throw e })]
  const [c] = await Promise.all([code, ...pipes])
  if (c) throw new Error(err.trim().split('\n').slice(-3).join(' ') || `El comando falló con código ${c}`)
}
const sh = (c: string, cmd: string, input = false) => ['exec', ...(input ? ['-i'] : []), c, 'sh', '-c', cmd]
const DUMP: Record<string, string> = {
  postgres: 'pg_dump -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc',
  mysql: 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqldump -h 127.0.0.1 -u root --single-transaction --set-gtid-purged=OFF --routines --triggers --events --no-tablespaces "$MYSQL_DATABASE"',
  mongo: 'mongodump --quiet --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin',
}
const LOAD: Record<string, string> = {
  postgres: 'pg_restore -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner --single-transaction --exit-on-error',
  mysql: 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -h 127.0.0.1 -u root "$MYSQL_DATABASE"',
  mongo: 'mongorestore --quiet --drop --archive --gzip -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin',
}
const mounts = (s: Service, ro: boolean) => (s.deployed ?? s.config).volumes.flatMap(v => ['--mount', `type=volume,src=${volName(s.id, v.name)},dst=/v/${v.name}${ro ? ',readonly' : ''}`])
/** Contenedor auxiliar sin red; usa la imagen del proxy, que siempre está. */
const helper = async (args: string[], cmd: string) => ['run', '--rm', '-i', '--network', 'none', '--label', `${PREFIX}.helper=1`, ...args, '--entrypoint', 'sh', (await docker.getContainer(edgeName).inspect()).Config.Image, '-c', cmd]
const container = (s: Service) => { const d = db.liveDeployment(s.id); return d?.status === 'ACTIVE' && d.containers[0] ? d.containers[0] : bad('El servicio tiene que estar corriendo') }

const busy = new Set<string>()
export const anyBusy = () => busy.size > 0
export const isBusy = (sid: string) => busy.has(sid)
export function create(s: Service, reason: string, done?: () => void): string {
  if (busy.has(s.id)) bad('Ya hay un backup o una restauración en curso')
  if (!(s.deployed ?? s.config).volumes.length) bad('Este servicio no tiene un volumen para copiar')
  const format = s.kind === 'database' && DUMP[s.icon] ? s.icon : 'volume', c = format === 'volume' ? '' : container(s), id = db.newId()
  busy.add(s.id)
  db.run("INSERT INTO backups(id,service_id,format,reason,status,created) VALUES(?,?,?,?,'RUNNING',?)", id, s.id, format, reason, Date.now())
  void (async () => {
    try {
      if (s.icon === 'redis') await run(sh(container(s), 'redis-cli save'), {}).catch(() => {})
      const tmp = `${file(id)}.part`
      // En pausa, los archivos quedan quietos: la copia equivale a un corte de luz, que SQLite y las bases saben recuperar.
      const live = format === 'volume' ? db.liveDeployment(s.id)?.containers ?? [] : [], paused: string[] = []
      try {
        for (const n of live) await docker.getContainer(n).pause().then(() => { paused.push(n) }, () => {})
        await run(format === 'volume' ? await helper(mounts(s, true), 'tar -czf - -C /v .') : sh(c, DUMP[format]), { out: fs.createWriteStream(tmp, { mode: 0o600 }) })
      } finally { for (const n of paused) await docker.getContainer(n).unpause().catch(() => {}) }
      fs.renameSync(tmp, file(id))
      const size = fs.statSync(file(id)).size, b = one(id)!, cfg = settings()
      let error: string | null = null, remote: string | null = null
      if (cfg.s3) try { remote = `anden/${s.id}/${fileName(s, b)}`; await s3.upload(cfg.s3, remote, file(id)) } catch (e: any) { remote = null; error = `Se guardó en este servidor, pero falló la copia externa: ${e.message}`; notify(`Backup de ${s.name}: falló la copia externa`, e.message) }
      db.run("UPDATE backups SET status='DONE', size=?, remote=?, error=?, finished=? WHERE id=?", size, remote, error, Date.now(), id)
      await prune(s.id)
    } catch (e: any) {
      fs.rmSync(`${file(id)}.part`, { force: true })
      db.run("UPDATE backups SET status='FAILED', error=?, finished=? WHERE id=?", String(e.message).slice(0, 500), Date.now(), id)
      notify(`Backup de ${s.name}: falló`, e.message)
    } finally { busy.delete(s.id); done?.() }
  })()
  return id
}
const createAndWait = (s: Service, reason: string) => new Promise<BackupRow>((ok, no) => { try { const id = create(s, reason, () => ok(one(id)!)) } catch (e) { no(e) } })

export async function remove(b: BackupRow) {
  const cfg = settings(); if (b.remote && cfg.s3) await s3.remove(cfg.s3, b.remote)
  fs.rmSync(file(b.id), { force: true }); db.run('DELETE FROM backups WHERE id=?', b.id)
}
/** Los manuales no vencen; se conserva la cantidad elegida de los automáticos. */
async function prune(sid: string) {
  for (const b of list(sid).filter(b => b.reason !== 'Manual' && b.status === 'DONE').slice(settings().keep)) await remove(b).catch(e => console.warn('backup prune', e.message))
  for (const b of list(sid).filter(b => b.status === 'FAILED').slice(3)) await remove(b).catch(() => {})
}
export const forget = (sid: string) => list(sid).forEach(b => fs.rmSync(file(b.id), { force: true }))
export async function local(b: BackupRow): Promise<string> {
  if (!fs.existsSync(file(b.id))) { const cfg = settings(); if (!b.remote || !cfg.s3) bad('Falta el archivo del backup'); await s3.download(cfg.s3!, b.remote!, `${file(b.id)}.part`); fs.renameSync(`${file(b.id)}.part`, file(b.id)) }
  return file(b.id)
}
/** Antes de pisar los datos guarda una copia del estado actual. */
export async function restore(s: Service, b: BackupRow) {
  if (b.status !== 'DONE') bad('Este backup no está completo')
  const src = await local(b), safety = await createAndWait(s, 'Antes de restaurar')
  if (safety.status !== 'DONE') bad(`No se restauró nada: falló el backup de seguridad (${safety.error})`)
  if (busy.has(s.id)) bad('Ya hay un backup o una restauración en curso')
  busy.add(s.id)
  try {
    if (b.format !== 'volume') return await run(sh(container(s), LOAD[b.format], true), { in: fs.createReadStream(src) })
    const names = db.liveDeployment(s.id)?.containers ?? []
    // Se verifica el archivo completo antes de borrar nada.
    await run(await helper([], 'tar -tzf - >/dev/null'), { in: fs.createReadStream(src) })
    for (const n of names) await docker.getContainer(n).stop({ t: 30 }).catch(ignore(304))
    try { await run(await helper(mounts(s, false), 'for d in /v/*; do find "$d" -mindepth 1 -delete; done; tar -xzf - -C /v'), { in: fs.createReadStream(src) }) }
    finally { for (const n of names) await docker.getContainer(n).start().catch(ignore(304)) }
  } finally { busy.delete(s.id) }
}

/* ---------- Copia del propio panel ---------- */
export function recoveryCode(): string { let c = db.setting('recovery_code'); if (!c) db.setSetting('recovery_code', c = crypto.randomBytes(20).toString('hex')); return c }
/** Compatible con `openssl enc -d -aes-256-cbc -pbkdf2`: se puede abrir sin Andén. */
export function seal(data: Buffer, pass: string): Buffer {
  const salt = crypto.randomBytes(8), k = crypto.pbkdf2Sync(pass, salt, 10_000, 48, 'sha256'), c = crypto.createCipheriv('aes-256-cbc', k.subarray(0, 32), k.subarray(32))
  return Buffer.concat([Buffer.from('Salted__'), salt, c.update(data), c.final()])
}
export async function panelBackup(): Promise<Buffer> {
  const tmp = fs.mkdtempSync(path.join(DATA, 'tmp-'))
  try {
    db.run('VACUUM INTO ?', path.join(tmp, 'anden.db')); fs.copyFileSync(path.join(DATA, 'secret.key'), path.join(tmp, 'secret.key'))
    const chunks: Buffer[] = [], p = spawn('tar', ['-czf', '-', '-C', tmp, 'anden.db', 'secret.key'], { stdio: ['ignore', 'pipe', 'inherit'] })
    const end = new Promise<number | null>((ok, no) => { p.on('close', ok); p.on('error', no) })
    for await (const c of p.stdout) chunks.push(c as Buffer)
    if (await end) throw new Error('Falló la copia del panel')
    return seal(Buffer.concat(chunks), recoveryCode())
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
export async function daily(now = new Date()) {
  const cfg = settings(), day = now.toISOString().slice(0, 10)
  if (!cfg.enabled || now.getUTCHours() < cfg.hour || db.setting('last_backup_day') === day) return
  db.setSetting('last_backup_day', day)
  for (const s of db.allServices()) if (s.deployed?.volumes.length && s.kind !== 'sandbox' && db.liveDeployment(s.id)) await createAndWait(s, 'Automático').catch(e => notify(`Backup de ${s.name}: falló`, e.message))
  if (cfg.s3) try { const f = path.join(dir, 'panel.enc'); fs.writeFileSync(f, await panelBackup(), { mode: 0o600 }); await s3.upload(cfg.s3, `anden/panel/${now.getUTCDay()}.tar.gz.enc`, f); fs.rmSync(f) } catch (e: any) { notify('Falló la copia del panel', e.message) }
}
