import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { ContainerCreateOptions } from 'dockerode'
import { DATA, FUNCTION_IMAGE, POLL_SECONDS } from './config.ts'
import * as db from './db.ts'
import { LABEL, docker, exec, hasImage, ignore, imgName, logs, netName, pull, putFile, removeContainer, volName } from './docker.ts'
import * as edge from './edge.ts'
import { notify } from './alerts.ts'
import { forget, isBusy } from './backups.ts'
import { gh } from './github.ts'
import { build, clone, remoteHead, unpack, watchMatches } from './build.ts'
import { readRepoFile } from './repofile.ts'
import { PG_SSL_ENTRY, selfSigned } from './pgssl.ts'
import { Resolver, applyPatch, cronMatches, deployOrder, needsBuild, references, slug } from './model.ts'
import type { Config, Deployment, Env, RepoFile, Service } from './types.ts'
import { PREFIX, PRIVATE_SUFFIX } from './config.ts'

export const events = new EventEmitter().setMaxListeners(0)
export const buildLog = (id: string) => path.join(DATA, 'logs', `${id}.build.log`)
export const oldLog = (id: string) => path.join(DATA, 'logs', `${id}.deploy.log`)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const KEEP_IMAGES = 5

const chains = new Map<string, Promise<void>>()
const active = new Map<string, Promise<void>>()
let building = 0
const waiting: (() => void)[] = []
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (building >= 2) await new Promise<void>(r => waiting.push(r)); else building++
  try { return await fn() } finally { const n = waiting.shift(); if (n) n(); else building-- }
}

/** Encola un deployment. Los de un mismo servicio corren de a uno. */
export function enqueue(s: Service, o: { message: string; via: string; config?: Config; image?: string | null; sha?: string | null; author?: string | null; repoFile?: RepoFile | null; after?: Promise<void>[] }): string {
  const config = o.config ?? s.config
  const id = db.insertDeployment(s.id, config, o.message, o.via)
  if (o.image) db.patchDeployment(id, { image: o.image, sha: o.sha ?? null, author: o.author ?? null })
  // Al reutilizar una imagen no se vuelve a leer el repositorio: se conserva lo que decía su archivo.
  if (o.image && o.repoFile) db.saveRepoFile(id, o.repoFile)
  db.saveDeployed(s.id, config)
  const prev = chains.get(s.id) ?? Promise.resolve()
  const p: Promise<void> = Promise.allSettled([prev, ...(o.after ?? [])]).then(() => execute(id)).catch(e => console.error('deploy', id, e))
  chains.set(s.id, p); active.set(id, p)
  void p.finally(() => { active.delete(id); if (chains.get(s.id) === p) chains.delete(s.id) })
  return id
}
export const busy = () => active.size > 0
export const isLocked = (sid: string) => chains.has(sid)
/** Corre algo en la misma fila que los deploys del servicio. */
export function locked<T>(sid: string, fn: () => Promise<T>): Promise<T> {
  const r = (chains.get(sid) ?? Promise.resolve()).then(fn), p = r.then(() => {}, () => {})
  chains.set(sid, p); void p.then(() => { if (chains.get(sid) === p) chains.delete(sid) })
  return r
}
export const wait = (id: string) => active.get(id) ?? Promise.resolve()

export function deployEnv(envId: string, only?: string[]): string[] {
  const list = db.services(envId), ids = list.filter(s => only ? only.includes(s.id) : JSON.stringify(s.config) !== JSON.stringify(s.deployed)).map(s => s.id)
  const deps = (id: string) => { const s = list.find(x => x.id === id); return s ? references(s, list) : [] }
  const jobs = new Map<string, Promise<void>>(), out: string[] = []
  for (const id of deployOrder(ids, deps)) {
    const s = list.find(x => x.id === id)!, live = db.liveDeployment(id)
    // Pedir el deploy de un servicio sin cambios pendientes significa traer el último commit.
    const same = JSON.stringify(s.config) === JSON.stringify(s.deployed)
    const reuse = !same && !!live?.image && !!s.deployed && s.config.source.type !== 'image' && !needsBuild(live.config, { ...s.config, ...live.repoFile?.patch })
    const dep = enqueue(s, {
      message: live && reuse ? live.message : s.config.source.type === 'image' ? s.config.source.image : live ? 'Despliegue de cambios' : 'Primer deploy', via: 'panel',
      ...(reuse ? { image: live!.image, sha: live!.sha, author: live!.author, repoFile: live!.repoFile } : {}),
      after: deps(id).map(d => jobs.get(d)).filter(x => !!x),
    })
    jobs.set(id, wait(dep)); out.push(dep)
  }
  return out
}

function context(sid: string) {
  const s = db.service(sid), e = s && db.env(s.env_id), p = e && db.project(e.project_id)
  return s && e && p ? { s, e, p } : null
}

async function execute(id: string) {
  const d = db.deployment(id), ctx = d && context(d.service_id)
  if (!d || !ctx || d.status !== 'QUEUED') return
  const { e, p } = ctx, s: Service = { ...ctx.s, config: d.config }
  let c = d.config
  const file = fs.createWriteStream(buildLog(id), { flags: 'a', mode: 0o600 })
  const log = (t: string) => { file.write(t); events.emit(`log:${id}`, t) }
  const step = (t: string) => log(`\x1b[35m==> ${t}\x1b[0m\n`)
  let created: string[] = []
  try {
    db.patchDeployment(id, { status: 'BUILDING' })
    const resolver = new Resolver(db.services(e.id).map(x => x.id === s.id ? s : x), e, p.name), vars = resolver.vars(s)
    let image = d.image
    const src = c.source
    if (src.type === 'image' || src.type === 'function') {
      image = src.type === 'image' ? src.image : FUNCTION_IMAGE
      if (!image.includes('@') && !/:[^/]+$/.test(image)) image += ':latest'
      if (src.type === 'image' || !await hasImage(image)) {
        step(`Descargando ${image}`)
        await pull(image, log).catch(async err => { if (await hasImage(image!)) log(`Falló la descarga (${err.message}); se usa la copia local\n`); else throw err })
      }
    } else if (!image || !await hasImage(image)) {
      const last = db.deployments(s.id).find(x => x.id !== id && x.sha && ['ACTIVE', 'SLEEPING', 'CRASHED', 'COMPLETED', 'REMOVED'].includes(x.status))
      const co = src.type === 'repo' ? await clone(src.repo, src.branch, last?.sha ?? null, log) : await unpack(s.id)
      try {
        if (co.sha) db.patchDeployment(id, { sha: co.sha, author: co.author, message: co.message })
        const rf = readRepoFile(co.dir, d.base, e)
        s.config = c = rf?.config ?? d.base
        if (rf) { co.dockerfile = rf.dockerfile; log(`Usando ${rf.file.name}: ${Object.entries(rf.file.set).map(([k, v]) => `${k} = ${v}`).join(', ') || 'sin ajustes'}\n${rf.file.ignored.length ? `Sin efecto acá, se ignora: ${rf.file.ignored.join(', ')}\n` : ''}`) }
        db.saveRepoFile(id, rf?.file ?? null)
        if (d.via === 'GitHub' && c.watch.length && co.changed && !watchMatches(c.watch, co.changed)) {
          log('No hay cambios en las rutas vigiladas. Se omite.\n')
          db.patchDeployment(id, { status: 'SKIPPED', finished: Date.now() }); return
        }
        image = imgName(s.id, id)
        await slot(() => build(co, c, vars, image!, log))
      } finally { fs.rmSync(co.dir, { recursive: true, force: true }) }
    } else { step('Reutilizando la imagen existente'); if (d.repoFile) s.config = c = applyPatch(d.base, d.repoFile.patch) }
    const info = await hasImage(image)
    if (!info) throw new Error(`La imagen ${image} no existe`)

    const exposed = Object.keys(info.Config.ExposedPorts ?? {}).filter(x => x.endsWith('/tcp')).map(x => parseInt(x)).sort((a, b) => a - b)
    const port = c.port ?? (Number(vars.PORT) || (src.type === 'image' ? exposed[0] ?? null : 3000))
    db.patchDeployment(id, { status: 'DEPLOYING', image, port })
    if (!db.service(s.id)) return
    await edge.joinEnv(e.id, e.n)

    // Postgres acepta conexiones con y sin SSL, como en Railway. Sólo con el arranque propio de la imagen oficial y sus derivadas.
    const own = c.args.length ? c.args.map(a => resolver.text(s, a)) : info.Config.Cmd ?? []
    const cert = s.icon === 'postgres' && src.type === 'image' && !c.start && own[0] === 'postgres' && String(info.Config.Entrypoint).endsWith('docker-entrypoint.sh') && !own.some(a => /^ssl=/.test(a))
      ? await selfSigned(`${slug(s.name)}.${PRIVATE_SUFFIX}`).catch(err => { log(`Postgres arranca sin SSL: ${err.message}\n`); return null }) : null
    const spec = (name: string, extra: Partial<ContainerCreateOptions> = {}): ContainerCreateOptions => ({
      name, Image: image!, Env: Object.entries(vars).map(([k, v]) => `${k}=${v}`),
      Labels: { [LABEL]: '1', [`${PREFIX}.service`]: s.id, [`${PREFIX}.deployment`]: id },
      ...(s.kind === 'sandbox' ? { Entrypoint: ['/bin/sh', '-c', 'trap exit TERM; while :; do sleep 3600 & wait $!; done'] }
        : src.type === 'function' ? { WorkingDir: '/app', Entrypoint: [], Cmd: ['bun', 'run', '/app/index.tsx'] }
        : c.start ? { Entrypoint: ['/bin/sh', '-c', c.start], Cmd: [] }
        : cert ? { Entrypoint: PG_SSL_ENTRY, Cmd: /^(docker\.io\/)?(library\/)?(postgres|pgvector\/pgvector):/.test(image!) && !own.some(a => a.startsWith('shared_preload_libraries=')) ? [...own, '-c', 'shared_preload_libraries=pg_stat_statements'] : own }
        : c.args.length ? { Cmd: c.args.map(a => resolver.text(s, a)) } : {}),
      HostConfig: {
        NetworkMode: netName(e.id), Init: !/\/init\b/.test(`${info.Config.Entrypoint ?? ''} ${c.start}`), SecurityOpt: ['no-new-privileges'], PidsLimit: 4096,
        NanoCpus: Math.round(c.cpu * 1e9) || undefined, Memory: c.memMb * 1048576 || undefined,
        RestartPolicy: c.cron ? { Name: 'no' } : c.restart === 'on-failure' ? { Name: 'on-failure', MaximumRetryCount: 10 } : { Name: c.restart },
        Mounts: c.volumes.map(v => ({ Type: 'volume' as const, Source: volName(s.id, v.name), Target: v.mount })),
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        ...(c.tcp ? { PortBindings: { [`${c.tcp.port}/tcp`]: [{ HostPort: String(c.tcp.hostPort) }] } } : {}),
      },
      ...(c.tcp ? { ExposedPorts: { [`${c.tcp.port}/tcp`]: {} } } : {}),
      ...extra,
    })
    const make = async (o: ContainerCreateOptions) => {
      created.push(o.name!)
      await docker.createContainer(o)
      if (src.type === 'function') await putFile(o.name!, '/', 'app/index.tsx', src.code)
      if (cert) await putFile(o.name!, '/', 'etc/anden-ssl.pem', cert, 0o600)
      for (const f of c.files) await putFile(o.name!, '/', f.path.slice(1), resolver.text(s, f.content))
    }

    if (c.preDeploy) {
      step(`Previo al deploy: ${c.preDeploy}`)
      const name = `${PREFIX}-${s.id}-${id}-pre`, o = spec(name, { Entrypoint: ['/bin/sh', '-c', c.preDeploy], Cmd: [] })
      o.HostConfig = { ...o.HostConfig, RestartPolicy: { Name: 'no' }, PortBindings: {} }
      await make(o); await docker.getContainer(name).start()
      const l = await logs(name, { follow: true, tail: 1000 })
      l.stream.on('data', x => log(String(x)))
      const r = await docker.getContainer(name).wait()
      await removeContainer(name, 0); created = []
      if (r.StatusCode) throw new Error(`El comando previo al deploy falló con código ${r.StatusCode}`)
    }

    const old = db.deployments(s.id, 1000).filter(x => x.id !== id && x.containers.length)
    // Dos contenedores no pueden compartir datos ni puerto: en ese caso primero se detiene el anterior.
    const exclusive = c.volumes.length > 0 || !!c.tcp || old.some(o => o.config.tcp || o.config.volumes.length) || !!c.cron
    if (exclusive && old.length) {
      step('Deteniendo el deploy anterior')
      for (const o of old) for (const n of o.containers) await docker.getContainer(n).stop({ t: 30 }).catch(ignore(304, 404))
    }
    const names = Array.from({ length: c.cron ? 1 : c.replicas }, (_, i) => `${PREFIX}-${s.id}-${id}-${i}`)
    try {
      step(`Arrancando ${names.length} réplica${names.length > 1 ? 's' : ''}`)
      for (const n of names) {
        await make(spec(n, { NetworkingConfig: { EndpointsConfig: { [netName(e.id)]: { Aliases: [slug(s.name), `${slug(s.name)}.${PRIVATE_SUFFIX}`] } } } }))
        if (!c.cron) await docker.getContainer(n).start()
      }
      if (!c.cron) {
        const probePort = c.healthPath || c.domains.length || c.source.type === 'function' ? port : null
        step(probePort ? `Healthcheck en el puerto ${probePort}${c.healthPath}` : 'Esperando a que el contenedor esté estable')
        await Promise.all(names.map(n => healthy(n, probePort, c)))
        if (s.kind === 'database') await databaseReady(s, names[0], vars)
        if (s.kind === 'bucket') await createBucket(names[0], vars.BUCKET)
      } else step(`Programado: ${c.cron} (UTC)`)
      if (!db.service(s.id)) throw new Error('Se borró el servicio')
      // El tráfico pasa al nuevo antes de dar de baja al anterior; si el proxy falla, se vuelve atrás.
      db.patchDeployment(id, { status: 'ACTIVE', containers: names })
      await edge.reload()
    } catch (err) {
      db.patchDeployment(id, { status: 'FAILED', containers: [] })
      for (const n of names) await tailInto(n, log)
      if (exclusive) {
        for (const n of names) await removeContainer(n, 0)
        for (const o of old) for (const n of o.containers) await docker.getContainer(n).start().catch(() => {})
      }
      throw err
    }
    created = []
    db.tx(() => {
      db.patchDeployment(id, { finished: Date.now() })
      for (const o of old) db.patchDeployment(o.id, { status: 'REMOVED', containers: [] })
    })
    // Margen para que terminen los pedidos que ya estaban en la versión anterior.
    if (old.length && !exclusive && c.domains.length) await sleep(2000)
    for (const o of old) await retire(o)
    step('Deploy exitoso')
    await pruneImages(s.id)
  } catch (err: any) {
    for (const n of created) await removeContainer(n, 0).catch(() => {})
    const m = String(err?.message ?? err).slice(0, 1000)
    log(`\x1b[31m${m}\x1b[0m\n`)
    db.patchDeployment(id, { status: 'FAILED', error: m, finished: Date.now() })
    notify(`Falló el deploy: ${s.name}`, `${p.name} / ${e.name}\n${m}`)
  } finally { file.end(); events.emit(`end:${id}`) }
}

export async function healthy(name: string, port: number | null, c: Config) {
  const t0 = Date.now(), limit = c.healthTimeout * 1000
  let restarts = 0
  for (;;) {
    const st = await docker.getContainer(name).inspect()
    restarts = st.RestartCount
    if (st.State.Status === 'exited' || st.State.Status === 'dead' || restarts >= 3) {
      if (st.State.ExitCode === 0 && c.restart !== 'always' && !port) return
      throw new Error(`El contenedor terminó con código ${st.State.ExitCode}${st.State.OOMKilled ? ' (sin memoria)' : ''}`)
    }
    if (port ? await edge.probe(name, port, c.healthPath) : st.State.Running && Date.now() - Date.parse(st.State.StartedAt) > 3000) return
    if (Date.now() - t0 > limit) throw new Error(port ? `La app no respondió al healthcheck en ${c.healthTimeout}s. Fijate que escuche en 0.0.0.0:${port}` : 'El contenedor no llegó a estar estable')
    await sleep(700)
  }
}
async function databaseReady(s: Service, name: string, v: Record<string, string>) {
  const cmd: Record<string, string[]> = {
    supabase: ['pg_isready', '-h', '127.0.0.1'], postgres: ['pg_isready', '-h', '127.0.0.1', '-U', v.POSTGRES_USER ?? 'postgres'],
    mysql: ['mysqladmin', 'ping', '-h', '127.0.0.1', '--protocol=tcp', '--silent'],
    redis: ['redis-cli', 'ping'],
    // Al crearse, Mongo levanta un servidor temporal que sólo escucha en 127.0.0.1: por la dirección de red se espera al definitivo.
    mongo: ['sh', '-c', 'mongosh --quiet --host "$(hostname -i | cut -d" " -f1)" --eval "db.runCommand({ping:1}).ok"'],
  }
  if (!cmd[s.icon]) return
  for (let i = 0; i < 120; i++) { if ((await exec(name, cmd[s.icon], { timeout: 10_000 }).catch(() => ({ code: 1 }))).code === 0) return; await sleep(1000) }
  throw new Error('La base de datos no aceptó conexiones a tiempo')
}
async function createBucket(name: string, bucket: string) {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error('Nombre de bucket inválido')
  let last = ''
  for (let i = 0; i < 60; i++) {
    const r = await exec(name, ['sh', '-c', 'echo "s3.bucket.list" | weed shell; echo "s3.bucket.create -name $B" | weed shell; echo s3.bucket.list | weed shell'], { env: [`B=${bucket}`], timeout: 30_000 }).catch(e => ({ out: Buffer.from(''), err: String(e) }))
    last = r.out + r.err
    if (new RegExp(`^\\s*${bucket}\\s`, 'm').test(String(r.out))) return
    await sleep(1000)
  }
  throw new Error(`No se pudo crear el bucket: ${last.slice(-300)}`)
}
async function tailInto(name: string, log: (s: string) => void) {
  try { const l = await logs(name, { follow: false, tail: 60 }); for await (const c of l.stream) log(String(c)) } catch { /* ya no existe */ }
}
/** Guarda los últimos logs y borra los contenedores. */
async function retire(d: Deployment) {
  const w = fs.createWriteStream(oldLog(d.id), { mode: 0o600 })
  for (const n of d.containers) { await docker.getContainer(n).stop({ t: 10 }).catch(ignore(304, 404)); try { const l = await logs(n, { follow: false, tail: 3000 }); for await (const c of l.stream) w.write(c) } catch { /* sin logs */ } await removeContainer(n, 0) }
  w.end()
}
async function pruneImages(sid: string) {
  const keep = new Set(db.deployments(sid, 500).filter(d => d.image?.startsWith(`${PREFIX}/`)).map(d => d.image!).filter((x, i, a) => a.indexOf(x) === i).slice(0, KEEP_IMAGES))
  for (const im of await docker.listImages({ filters: { reference: [`${PREFIX}/${sid}`] } })) for (const t of im.RepoTags ?? []) if (!keep.has(t)) await docker.getImage(t).remove().catch(() => {})
}

export async function stopDeployment(d: Deployment) {
  db.patchDeployment(d.id, { status: 'REMOVED', containers: [] })
  await edge.reload(); await retire(d)
}
export async function restart(d: Deployment) {
  for (const n of d.containers) await docker.getContainer(n).restart({ t: 10 })
  if (d.status !== 'ACTIVE') { db.patchDeployment(d.id, { status: 'ACTIVE' }); await edge.reload() }
}
export async function destroyService(s: Service) {
  db.run("UPDATE deployments SET status='REMOVED' WHERE service_id=? AND status='QUEUED'", s.id)
  await chains.get(s.id)
  const list = db.deployments(s.id, 1000)
  for (const c of await docker.listContainers({ all: true, filters: { label: [`${PREFIX}.service=${s.id}`] } })) await removeContainer(c.Id, 10)
  const vols = await docker.listVolumes({ filters: { name: [volName(s.id, '')] } })
  for (const v of vols.Volumes ?? []) if (v.Name.startsWith(volName(s.id, ''))) await docker.getVolume(v.Name).remove().catch(ignore(404))
  forget(s.id)
  db.run('DELETE FROM services WHERE id=?', s.id)
  await pruneImages(s.id)
  for (const d of list) for (const f of [buildLog(d.id), oldLog(d.id)]) fs.rmSync(f, { force: true })
  await edge.reload()
}
export async function destroyEnv(e: Env) {
  await Promise.all(db.services(e.id).map(destroyService))
  await edge.dropEnv(e.id); db.run('DELETE FROM envs WHERE id=?', e.id)
}

/* ---------- GitHub ---------- */
const lastSeen = new Map<string, string>()
async function ciPassed(repo: string, sha: string): Promise<boolean | null> {
  const m = /^https:\/\/github\.com\/(.+)$/.exec(repo)
  if (!m) return true
  const runs = (await gh(`/repos/${m[1]}/commits/${sha}/check-runs?per_page=100`)).check_runs as any[]
  if (runs.some(r => r.status !== 'completed')) return null
  return runs.every(r => ['success', 'neutral', 'skipped'].includes(r.conclusion))
}
export async function checkRepos(only?: string) {
  for (const s of db.allServices()) {
    const c = s.deployed
    if (!c || c.source.type !== 'repo' || !c.autoDeploy || (only && c.source.repo.toLowerCase() !== only.toLowerCase()) || chains.has(s.id)) continue
    try {
      const sha = await remoteHead(c.source.repo, c.source.branch), last = db.deployments(s.id, 1)[0]
      if (!sha || !last || last.sha === sha || lastSeen.get(s.id) === sha) continue
      if (c.waitCi) { const ok = await ciPassed(c.source.repo, sha); if (ok === null) continue; if (!ok) { lastSeen.set(s.id, sha); continue } }
      lastSeen.set(s.id, sha)
      if (!chains.has(s.id)) enqueue({ ...s, config: c }, { message: 'Commit nuevo', via: 'GitHub' })
    } catch (e: any) { console.warn(`Consulta a GitHub de ${s.name}: ${e.message}`) }
  }
}

/* ---------- Estado, métricas y cron ---------- */
const prev = new Map<string, { cpu: number; rx: number; tx: number; t: number }>()
let disks = new Map<string, number>()
async function sample() {
  const live = db.allServices().map(s => ({ s, d: db.liveDeployment(s.id) })).filter(x => x.d?.containers.length && x.d.status !== 'SLEEPING')
  let changed = false
  await Promise.all(live.map(async ({ s, d }) => {
    let cpu = 0, mem = 0, rx = 0, tx = 0, first = false, running = 0, code = 0
    for (const n of d!.containers) {
      const i = await docker.getContainer(n).inspect().catch(() => null)
      if (!i?.State.Running) { code ||= i?.State.ExitCode ?? 1; continue }
      if (i.State.Restarting) continue
      running++
      const x: any = await (docker.getContainer(n) as any).stats({ stream: false, 'one-shot': true }).catch(() => null)
      if (!x?.memory_stats?.usage) continue
      const nets = Object.values(x.networks ?? {}) as any[], now = { cpu: x.cpu_stats.cpu_usage.total_usage, rx: nets.reduce((a, b) => a + b.rx_bytes, 0), tx: nets.reduce((a, b) => a + b.tx_bytes, 0), t: Date.now() }
      const p = prev.get(n); prev.set(n, now)
      mem += x.memory_stats.usage - (x.memory_stats.stats?.inactive_file ?? 0)
      if (!p || now.cpu < p.cpu) { first = true; continue }
      const dt = (now.t - p.t) / 1000
      cpu += (now.cpu - p.cpu) / 1e9 / dt; rx += (now.rx - p.rx) / dt; tx += (now.tx - p.tx) / dt
    }
    // Durante un deploy o una restauración los contenedores se detienen a propósito.
    if (!d!.config.cron && !chains.has(s.id) && !isBusy(s.id) && db.deployment(d!.id)?.status === d!.status) {
      const st = running ? 'ACTIVE' : code === 0 ? 'COMPLETED' : 'CRASHED'
      if (st !== d!.status) { db.patchDeployment(d!.id, { status: st }); changed = true
        if (st === 'CRASHED') notify(`${s.name} está caído`, `El contenedor se detuvo con código ${code}.`)
        else if (d!.status === 'CRASHED' && st === 'ACTIVE') notify(`${s.name} volvió a funcionar`, 'El contenedor está corriendo de nuevo.') }
    }
    const disk = s.config.volumes.length ? s.config.volumes.reduce((a, v) => a + (disks.get(volName(s.id, v.name)) ?? 0), 0) : null
    if (running && !first && db.service(s.id)) db.run('INSERT INTO metrics VALUES(?,?,?,?,?,?,?)', s.id, Date.now(), cpu, mem, rx, tx, disk)
  }))
  if (changed) await edge.reload()
}
async function sampleDisks() {
  const df: any = await (docker as any).df({ type: 'volume' }).catch(() => null)
  const list = df?.Volumes ?? df?.VolumeUsage?.Items
  if (list) disks = new Map(list.map((v: any) => [v.Name, v.UsageData?.Size ?? 0]))
}
async function cronTick(now: Date) {
  for (const s of db.allServices()) {
    const d = db.liveDeployment(s.id)
    if (!d?.config.cron || !d.containers[0] || !cronMatches(d.config.cron, now)) continue
    const c = docker.getContainer(d.containers[0])
    if (!(await c.inspect()).State.Running) await c.start().catch(e => console.warn('cron', s.name, e.message))
  }
}
export function every(ms: number, fn: () => Promise<void>) {
  let busy = false
  setInterval(async () => { if (busy) return; busy = true; try { await fn() } catch (e) { console.warn(fn.name, (e as Error).message) } finally { busy = false } }, ms)
}
export async function start() {
  // Un reinicio del panel no toca los contenedores, pero corta los deploys en curso.
  for (const r of db.all("SELECT id, service_id FROM deployments WHERE status IN ('QUEUED','BUILDING','DEPLOYING')")) {
    db.patchDeployment(r.id, { status: 'FAILED', error: 'Interrumpido por un reinicio del panel', finished: Date.now() })
    for (const c of await docker.listContainers({ all: true, filters: { label: [`${PREFIX}.deployment=${r.id}`] } })) await removeContainer(c.Id, 0)
    for (const n of db.liveDeployment(r.service_id)?.containers ?? []) await docker.getContainer(n).start().catch(() => {})
  }
  await edge.start()
  await sampleDisks()
  every(10_000, sample); every(300_000, sampleDisks)
  every(POLL_SECONDS * 1000, () => checkRepos())
  every(3600_000, async () => { db.run('DELETE FROM metrics WHERE ts<?', Date.now() - 7 * 864e5); db.run('DELETE FROM sessions WHERE expires<?', Date.now()) })
  let minute = Math.floor(Date.now() / 60_000)
  every(1000, async () => { const m = Math.floor(Date.now() / 60_000); if (m !== minute) { minute = m; await cronTick(new Date(m * 60_000)) } })
}
