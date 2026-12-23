/** Duerme los servicios sin visitas y los despierta con la primera. Mientras duermen, su dominio apunta a un contenedor chico que retiene el pedido. */
import crypto from 'node:crypto'
import { FUNCTION_IMAGE, PREFIX } from './config.ts'
import * as db from './db.ts'
import { LABEL, docker, edgeName, exec, hasImage, ignore, logs, netName, pull, putFile, removeContainer } from './docker.ts'
import * as edge from './edge.ts'
import * as engine from './engine.ts'
import { notify } from './alerts.ts'
import type { Config, Deployment } from './types.ts'

const MINUTE = Number(process.env.SLEEP_MINUTE_MS ?? 60_000), wait = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Un cron ya se detiene solo y un puerto TCP no pasa por el proxy, así que nadie podría despertarlo. */
export const canSleep = (c: Config) => c.sleep > 0 && c.domains.length > 0 && !c.cron && !c.tcp

/** Pide que despierten al servicio, espera la señal y reenvía el pedido original por el proxy. */
const SCRIPT = `const http=require('node:http'),fs=require('node:fs')
const {EDGE,KEY}=process.env,sleep=ms=>new Promise(r=>setTimeout(r,ms))
const wake=async(q,gone)=>{const host=(q.headers.host||'').toLowerCase().replace(/:\\d+$/,'');if(!/^[a-z0-9.-]{1,253}$/.test(host))return false
const t0=Date.now(),f='/tmp/wake-'+host;for(let i=0;i<1200&&!gone();i++){if(i%20===0)console.log('wake '+host);await sleep(100);try{if(fs.statSync(f).mtimeMs>=t0)return fs.readFileSync(f,'utf8').trim()==='ok'}catch{}}return false}
http.createServer(async(q,r)=>{let gone=false;r.on('close',()=>{gone=true});const ok=!q.headers['x-anden-wake']&&await wake(q,()=>gone);if(gone)return
const no=()=>{if(r.headersSent)return r.destroy();r.writeHead(503,{'retry-after':'5','content-type':'text/plain; charset=utf-8'});r.end('No se pudo iniciar este servicio. Probá de nuevo en un momento.')};if(!ok)return no()
const p=http.request({host:EDGE,port:80,method:q.method,path:q.url,headers:{...q.headers,'x-anden-wake':KEY}},x=>{r.writeHead(x.statusCode,x.headers);x.pipe(r)});p.on('error',no);r.on('close',()=>p.destroy());q.pipe(p)
}).on('upgrade',async(q,s)=>{s.on('error',()=>{});await wake(q,()=>s.destroyed);s.end('HTTP/1.1 503 Service Unavailable\\r\\nRetry-After: 1\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n')}).listen(8080)`

let following = false
async function ensureWaker() {
  const hash = crypto.createHash('sha256').update(SCRIPT + FUNCTION_IMAGE).digest('hex').slice(0, 12), c = docker.getContainer(edge.wakerName)
  let info = await c.inspect().catch(e => { ignore(404)(e); return null })
  if (info && info.Config.Labels[`${PREFIX}.waker`] !== hash) { await removeContainer(edge.wakerName, 1); info = null }
  if (!info) {
    if (!await hasImage(FUNCTION_IMAGE)) await pull(FUNCTION_IMAGE, () => {})
    await docker.createContainer({ name: edge.wakerName, Image: FUNCTION_IMAGE, Labels: { [LABEL]: '1', [`${PREFIX}.waker`]: hash }, Env: [`EDGE=${edgeName}`, `KEY=${edge.wakeKey()}`], Entrypoint: [], Cmd: ['bun', 'run', '/waker.js'], HostConfig: { NetworkMode: edge.coreNet, RestartPolicy: { Name: 'always' }, Memory: 256 * 1048576, Init: true, SecurityOpt: ['no-new-privileges'], LogConfig: { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } } } })
    await putFile(edge.wakerName, '/', 'waker.js', SCRIPT)
  }
  if (!info?.State.Running) await c.start()
  if (!following) await follow()
}
/** El contenedor avisa por su salida estándar: así funciona igual con el panel dentro o fuera de Docker. */
async function follow() {
  following = true
  const l = await logs(edge.wakerName, { follow: true, tail: 0 }).catch(e => { following = false; throw e })
  let rest = ''
  l.stream.on('data', c => { const lines = (rest + c).split('\n'); rest = lines.pop()!; for (const x of lines) { const h = / wake ([a-z0-9.-]+)$/.exec(x)?.[1]; if (h) void onVisit(h) } })
  l.stream.on('end', () => { following = false })
}
const waking = new Map<string, Promise<boolean>>()
async function onVisit(host: string) {
  const s = db.allServices().find(s => db.liveDeployment(s.id)?.config.domains.includes(host)); if (!s) return
  const ok = await wake(s.id)
  await exec(edge.wakerName, ['sh', '-c', 'echo "$R" > "/tmp/wake-$H"'], { env: [`R=${ok ? 'ok' : 'no'}`, `H=${host}`] }).catch(e => console.warn('waker', e.message))
}
export function wake(sid: string): Promise<boolean> {
  let p = waking.get(sid)
  if (!p) { p = engine.locked(sid, () => start(sid)).finally(() => waking.delete(sid)); waking.set(sid, p) }
  return p
}
async function start(sid: string): Promise<boolean> {
  const d = db.liveDeployment(sid), s = db.service(sid); if (!d || !s) return false
  if (d.status !== 'SLEEPING') return d.status === 'ACTIVE'
  try {
    for (const n of d.containers) await docker.getContainer(n).start().catch(ignore(304))
    await Promise.all(d.containers.map(n => engine.healthy(n, d.port, d.config)))
    touch(sid, d.id); db.patchDeployment(d.id, { status: 'ACTIVE' }); await edge.reload(); return true
  } catch (e: any) {
    db.patchDeployment(d.id, { status: 'CRASHED' }); await edge.reload().catch(() => {})
    notify(`${s.name} no se despertó`, e.message); return false
  }
}

const seen = new Map<string, { dep: string; count: number; at: number }>()
const touch = (sid: string, dep: string) => { const o = seen.get(sid); seen.set(sid, { dep, count: o?.count ?? 0, at: Date.now() }) }
/** Dirección como la muestra /proc/net/tcp: bytes al revés y puerto en hexadecimal. */
export const procAddr = (ip: string, port: number) => `${ip.split('.').reverse().map(x => Number(x).toString(16).padStart(2, '0')).join('')}:${port.toString(16).padStart(4, '0')}`.toUpperCase()
export function requestCounts(metrics: string): Map<string, number> {
  const m = new Map<string, number>()
  for (const x of metrics.matchAll(/^traefik_service_requests_total\{[^}]*service="([a-z0-9]+)@file"[^}]*\} ([\d.e+]+)$/gm)) m.set(x[1], (m.get(x[1]) ?? 0) + Number(x[2]))
  return m
}
async function traffic() {
  const r = await exec(edgeName, ['sh', '-c', 'wget -qO- http://127.0.0.1:8080/metrics && cat /proc/net/tcp && if [ -e /proc/net/tcp6 ]; then cat /proc/net/tcp6; fi']); if (r.code) throw new Error('El proxy no informó su tráfico')
  const t = String(r.out); return { counts: requestCounts(t), open: new Set([...t.matchAll(/^\s*\d+: \S+ (\S+) 01 /gm)].map(x => x[1].split(':')[0].slice(-8) + ':' + x[1].split(':')[1])) }
}
async function connected(d: Deployment, envId: string, open: Set<string>) {
  for (const n of d.containers) { const ip = (await docker.getContainer(n).inspect()).NetworkSettings.Networks[netName(envId)]?.IPAddress; if (ip && open.has(procAddr(ip, d.port!))) return true }
  return false
}
export async function tick() {
  const list = db.allServices().map(s => ({ s, d: db.liveDeployment(s.id) })).filter(x => x.d?.containers.length)
  if (!list.some(({ d }) => d!.status === 'SLEEPING' || canSleep(d!.config))) return
  await ensureWaker()
  const { counts, open } = await traffic()
  for (const { s, d } of list) {
    if (d!.status !== 'ACTIVE' || !d!.port || !canSleep(d!.config)) { if (d!.status !== 'SLEEPING') seen.delete(s.id); continue }
    const count = counts.get(s.id) ?? 0, o = seen.get(s.id)
    if (!o || o.dep !== d!.id || o.count !== count || await connected(d!, s.env_id, open)) { seen.set(s.id, { dep: d!.id, count, at: Date.now() }); continue }
    if (Date.now() - o.at >= d!.config.sleep * MINUTE && !engine.isLocked(s.id)) await engine.locked(s.id, () => stop(s.id, d!.id, s.env_id, count))
  }
}
async function stop(sid: string, dep: string, envId: string, count: number) {
  const d = db.liveDeployment(sid); if (!d || d.id !== dep || d.status !== 'ACTIVE') return
  // Primero se desvían las visitas nuevas y después se apaga: ninguna encuentra el servicio cerrado.
  db.patchDeployment(d.id, { status: 'SLEEPING' })
  try { await edge.reload() } catch (e) { db.patchDeployment(d.id, { status: 'ACTIVE' }); throw e }
  await wait(1000)
  // Una visita pudo entrar justo antes del desvío: si hay una en curso o hubo una nueva, sigue despierto.
  const late = await traffic().then(async t => (t.counts.get(sid) ?? 0) !== count || await connected(d, envId, t.open), () => true)
  if (late) { touch(sid, d.id); db.patchDeployment(d.id, { status: 'ACTIVE' }); return edge.reload() }
  for (const n of d.containers) await docker.getContainer(n).stop({ t: 30 }).catch(ignore(304, 404))
}
