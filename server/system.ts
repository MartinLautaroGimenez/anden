import fs from 'node:fs'
import { spawn } from 'node:child_process'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import * as db from './db.ts'
import * as backups from './backups.ts'
import * as previews from './previews.ts'
import * as update from './update.ts'
import * as s3 from './s3.ts'
import { alertConfig, notify, send, type Alerts } from './alerts.ts'
import { DATA, POLL_SECONDS } from './config.ts'
import { docker } from './docker.ts'
import { every } from './engine.ts'
import { bad } from './model.ts'

const cli = (...a: string[]) => new Promise<string>((ok, no) => { const p = spawn('docker', a); let o = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => o += d); p.on('error', no); p.on('close', c => c ? no(new Error(o.trim().slice(-300))) : ok(o)) })
export async function diskUsage() { const s = await fs.promises.statfs(DATA); return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) / (s.blocks - s.bfree + s.bavail) } }
let warned = false
async function watchDisk() {
  const d = await diskUsage(), p = Math.round(d.used * 100)
  if (p >= 85 && !warned) { warned = true; notify(`Disco al ${p}%`, `${(d.free / 1e9).toFixed(1)} GB libres. Hacé limpieza desde los ajustes del servidor.`) } else if (p < 80) warned = false
}
/** Sólo caché de compilación e imágenes sin etiqueta: nunca toca volúmenes ni imágenes en uso. */
export async function clean(all: boolean) { await cli('builder', 'prune', '-f', ...(all ? ['-a'] : ['--filter', 'until=168h'])); await cli('image', 'prune', '-f') }

const HIDDEN = '••••••••'
const svcOf = (r: FastifyRequest) => db.service((r.params as any).id) ?? bad('El servicio no existe')
const bk = (r: FastifyRequest) => backups.one((r.params as any).id) ?? bad('El backup no existe')
/** Docker tarda en medir la caché cuando hay muchas imágenes: se muestra el último valor conocido. */
let cacheSize = 0
const measure = () => (docker as any).df({ type: 'build-cache' }).then((df: any) => { cacheSize = df.BuildCacheUsage?.TotalSize ?? (df.BuildCache ?? []).reduce((n: number, x: any) => n + (x.Shared ? 0 : x.Size), 0) }, () => {})
export function routes(app: FastifyInstance) {
  app.get('/api/system', async () => {
    const b = backups.settings(), a = alertConfig()
    await Promise.race([measure(), new Promise(r => setTimeout(r, 800))])
    return { update: update.info(), disk: { ...await diskUsage(), cache: cacheSize }, backups: { ...b, s3: b.s3 && { ...b.s3, secret: HIDDEN } }, alerts: { ...a, telegramToken: a.telegramToken && HIDDEN, smtpPass: a.smtpPass && HIDDEN, discord: a.discord && HIDDEN } }
  })
  app.post('/api/system/clean', async () => { const a = await diskUsage(); await clean(true); return { freed: Math.max(0, (await diskUsage()).free - a.free) } })
  app.put('/api/system/alerts', async r => {
    const old = alertConfig(), b = r.body as any, n = { ...old }
    for (const k of Object.keys(old) as (keyof Alerts)[]) if (k !== 'smtpPort' && typeof b[k] === 'string' && b[k] !== HIDDEN) (n as any)[k] = b[k].trim().slice(0, 500)
    if (b.smtpPort !== undefined) n.smtpPort = Number.isInteger(b.smtpPort) && b.smtpPort > 0 && b.smtpPort < 65536 ? b.smtpPort : bad('Puerto SMTP inválido')
    if (n.telegramToken && !/^\d+:[\w-]{20,}$/.test(n.telegramToken)) bad('Eso no parece un token de bot de Telegram')
    if (n.discord && !/^https:\/\/(\w+\.)?discord(app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(n.discord)) bad('Eso no parece un webhook de Discord')
    db.setSetting('alerts', JSON.stringify(n)); return { ok: true }
  })
  app.post('/api/system/alerts/test', async () => { const r = await send('Alerta de prueba', 'Las alertas de Andén funcionan.'); if (r.errors.length) bad(r.errors.join('. ')); if (!r.sent.length) bad('Primero configurá al menos un canal'); return r })
  app.put('/api/system/backups', async r => {
    const old = backups.settings(), b = r.body as any, n = { ...old }
    if (b.enabled !== undefined) n.enabled = !!b.enabled
    if (b.hour !== undefined) n.hour = Number.isInteger(b.hour) && b.hour >= 0 && b.hour < 24 ? b.hour : bad('Hora inválida')
    if (b.keep !== undefined) n.keep = Number.isInteger(b.keep) && b.keep >= 1 && b.keep <= 90 ? b.keep : bad('Conservá entre 1 y 90 backups')
    if (b.s3 === null) n.s3 = null
    else if (b.s3) {
      const x = Object.fromEntries(['endpoint', 'region', 'bucket', 'key', 'secret'].map(k => [k, String(b.s3[k] ?? '').trim()])) as unknown as s3.S3
      if (x.secret === HIDDEN) x.secret = old.s3?.secret ?? ''
      try { if (!/^https?:$/.test(new URL(x.endpoint).protocol)) throw 0 } catch { bad('Endpoint inválido') }
      if (!x.bucket || !x.key || !x.secret) bad('Completá todos los campos'); x.region ||= 'auto'
      // Se prueba escribir, leer y borrar antes de guardar.
      const f = `${DATA}/s3-test`, k = 'anden/test.txt'
      try { fs.writeFileSync(f, 'ok'); await s3.upload(x, k, f); await s3.download(x, k, f); if (fs.readFileSync(f, 'utf8') !== 'ok') throw new Error('El archivo de prueba volvió distinto'); await s3.remove(x, k) } catch (e: any) { bad(e.message) } finally { fs.rmSync(f, { force: true }) }
      n.s3 = x
    }
    db.setSetting('backups', JSON.stringify(n)); return { ok: true }
  })
  app.get('/api/system/recovery', async () => ({ code: backups.recoveryCode() }))
  app.get('/api/system/panel-backup', async (_r, rep) => rep.header('Content-Disposition', 'attachment; filename="anden-panel.tar.gz.enc"').type('application/octet-stream').send(await backups.panelBackup()))
  app.post('/api/system/update/check', async () => update.check().catch(e => bad(e.message)))
  app.post('/api/system/update', async () => { await update.start(); return { ok: true } })
  app.put('/api/system/update', async r => { db.setSetting('auto_update', (r.body as any).auto ? '1' : null); return { ok: true } })

  app.get('/api/services/:id/backups', async r => backups.list(svcOf(r).id))
  app.post('/api/services/:id/backups', async r => ({ id: backups.create(svcOf(r), 'Manual') }))
  app.get('/api/backups/:id/file', async (r, rep) => { const b = bk(r); if (b.status !== 'DONE') bad('Este backup no está completo'); return rep.header('Content-Disposition', `attachment; filename="${backups.fileName(db.service(b.service_id)!, b)}"`).type('application/octet-stream').send(fs.createReadStream(await backups.local(b))) })
  app.post('/api/backups/:id/restore', async r => { const b = bk(r), s = db.service(b.service_id)!; if ((r.body as any)?.confirm !== s.name) bad('Escribí el nombre del servicio para confirmar'); await backups.restore(s, b).catch(e => bad(`Falló la restauración: ${e.message}`)); return { ok: true } })
  app.delete('/api/backups/:id', async r => { const b = bk(r); if (b.status === 'RUNNING') bad('Esperá a que termine el backup'); await backups.remove(b).catch(e => bad(e.message)); return { ok: true } })
}
export function startJobs() {
  every(300_000, watchDisk); every(Math.max(15, POLL_SECONDS) * 1000, previews.tick); every(60_000, () => backups.daily()); every(600_000, () => update.tick()); every(864e5, () => clean(false))
  void watchDisk().catch(() => {}); update.announce(); void update.check().catch(() => {})
  setTimeout(update.announce, 100_000)
  setTimeout(() => void update.tick().catch(e => console.warn('update', e.message)), 45_000)
}
