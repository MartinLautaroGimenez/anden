/** Autoactualización: un contenedor auxiliar trae el código, compila y reemplaza el panel. Si el nuevo no responde, vuelve la imagen anterior. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { DATA, PREFIX } from './config.ts'
import * as db from './db.ts'
import { docker } from './docker.ts'
import { gitEnv, remoteHead } from './build.ts'
import { anyBusy } from './backups.ts'
import { busy } from './engine.ts'
import { notify } from './alerts.ts'
import { bad } from './model.ts'

const SRC = process.env.SOURCE_DIR ?? '/src', state = path.join(DATA, 'update.json')
const git = (...a: string[]) => { const r = spawnSync('git', ['-c', `safe.directory=${SRC}`, '-C', SRC, ...a], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : '' }
export interface UpdateInfo { supported: boolean; current: string; latest: string; available: boolean; auto: boolean; running: boolean; last: { status: string; sha: string; at: number } | null }
let latest = ''
const readState = () => { try { return JSON.parse(fs.readFileSync(state, 'utf8')) } catch { return null } }
/** El panel sabe qué versión corre por la marca que deja la compilación; el directorio puede estar más adelante. */
const running = () => process.env.ANDEN_SHA || git('rev-parse', 'HEAD')
export function info(): UpdateInfo {
  const supported = fs.existsSync(path.join(SRC, '.git')) && fs.existsSync('/.dockerenv'), current = running(), last = readState()
  return { supported, current, latest, available: !!latest && !!current && latest !== current, auto: db.setting('auto_update') === '1', running: last?.status === 'running' && Date.now() - last.at < 30 * 60_000, last }
}
export async function check() {
  const url = git('remote', 'get-url', 'origin'), branch = git('rev-parse', '--abbrev-ref', 'HEAD')
  if (url && branch) latest = await remoteHead(url, branch) ?? ''
  return info()
}
export const SCRIPT = `
say() { printf '{"status":"%s","sha":"%s","at":%s000}' "$1" "$SHA" "$(date +%s)" > /data/update.json; }
SHA="$TARGET"; say running
OLD=$(git rev-parse HEAD)
fail() { say "$1"; exit 1; }
git fetch -q origin "$BRANCH" && git merge -q --ff-only FETCH_HEAD || fail "No se pudo actualizar el código. ¿Hay cambios locales?"
SHA=$(git rev-parse HEAD); export ANDEN_SHA="$SHA"
docker tag "$IMAGE" "$IMAGE:previous"
docker compose build panel || { git reset -q --keep "$OLD"; fail "La versión nueva no compiló. Sigue corriendo la actual."; }
docker compose up -d --no-build --no-deps panel
for i in $(seq 1 45); do
  [ "$(docker inspect -f '{{.State.Health.Status}}' "$PANEL" 2>/dev/null)" = healthy ] && { say done; docker image prune -f >/dev/null; exit 0; }
  [ "$(docker inspect -f '{{.RestartCount}}' "$PANEL" 2>/dev/null || echo 0)" -ge 4 ] && break
  sleep 2
done
docker tag "$IMAGE:previous" "$IMAGE"; git reset -q --keep "$OLD"; export ANDEN_SHA="$OLD"
docker compose up -d --no-build --no-deps --force-recreate panel
fail "La versión nueva no arrancó. Se restauró la anterior."
`
export async function start() {
  const i = await check()
  if (!i.supported) bad('Para actualizar desde el panel hace falta la instalación con Docker Compose')
  if (i.running) bad('Ya hay una actualización en curso')
  if (!i.available) bad('Andén está al día')
  if (busy() || anyBusy()) bad('Esperá a que terminen los deploys y backups en curso')
  const me = await docker.getContainer(os.hostname()).inspect(), src = me.Mounts.find(m => m.Destination === SRC)?.Source, data = me.Mounts.find(m => m.Destination === DATA) as any
  if (!src || !data) bad('La carpeta de instalación no está montada')
  const url = git('remote', 'get-url', 'origin'), g = await gitEnv(url), n = Number(g.GIT_CONFIG_COUNT ?? 0)
  const env = { ...g, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'safe.directory', [`GIT_CONFIG_VALUE_${n}`]: src!, TARGET: i.latest, BRANCH: git('rev-parse', '--abbrev-ref', 'HEAD'), IMAGE: me.Config.Image, PANEL: me.Name.slice(1) }
  fs.writeFileSync(state, JSON.stringify({ status: 'running', sha: i.latest, at: Date.now() }))
  const c = await docker.createContainer({ Image: me.Config.Image, Entrypoint: ['/bin/sh', '-c', SCRIPT], Cmd: [], WorkingDir: src, Env: Object.entries(env).map(([k, v]) => `${k}=${v}`), Labels: { [`${PREFIX}.updater`]: '1' }, Healthcheck: { Test: ['NONE'] }, HostConfig: { AutoRemove: true, Mounts: [{ Type: 'bind', Source: src!, Target: src! }, { Type: 'volume', Source: data.Name, Target: '/data' }, { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' }] } })
  await c.start()
}
export async function tick() {
  if (!info().supported) return
  const i = await check()
  // Una versión que ya falló no se reintenta sola.
  if (i.auto && i.available && !i.running && !busy() && !anyBusy() && !(i.last?.sha === i.latest && i.last.status !== 'done')) await start()
}
export function announce() {
  const l = readState(); if (!l || l.status === 'running' || db.setting('update_seen') === String(l.at)) return
  db.setSetting('update_seen', String(l.at)); notify(l.status === 'done' ? 'Andén se actualizó' : 'Falló la actualización de Andén', l.status === 'done' ? `Versión ${l.sha.slice(0, 7)}` : l.status)
}
