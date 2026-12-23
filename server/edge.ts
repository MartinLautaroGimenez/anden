/** Proxy de entrada: un Traefik que se conecta a la red de cada entorno. Cambia las rutas sin cerrar los puertos, así un deploy no corta conexiones. */
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ACME_EMAIL, HTTPS_PORT, HTTP_PORT, PREFIX, TLS } from './config.ts'
import * as db from './db.ts'
import { LABEL, connect, docker, edgeName, ensureNetwork, exec, hasImage, ignore, netName, pull, putFile, removeContainer } from './docker.ts'

const IMAGE = 'traefik:v3', PRIVATE = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8'
export const coreNet = `${PREFIX}-core`, wakerName = `${PREFIX}-waker`
/** Clave con la que el despertador reenvía un pedido sin pasar otra vez por la redirección a HTTPS. */
export const wakeKey = () => { let k = db.setting('wake_key'); if (!k) db.setSetting('wake_key', k = crypto.randomBytes(24).toString('hex')); return k }

/** JSON es YAML válido. Los dominios ya vienen validados, así que no pueden escapar de la regla. */
function routes(): Record<string, any> {
  const routers: any = {}, services: any = {}
  const add = (id: string, domains: string[], urls: string[]) => {
    services[id] = { loadBalancer: { servers: urls.map(url => ({ url })) } }
    const tls = TLS === 'auto' ? domains.filter(d => !d.endsWith('.localhost')) : [], rule = (d: string[]) => d.map(x => `Host(\`${x}\`)`).join(' || '), plain = domains.filter(d => !tls.includes(d))
    if (plain.length) routers[id] = { entryPoints: ['web'], rule: rule(plain), service: id, middlewares: ['again'] }
    if (tls.length) {
      routers[`${id}-tls`] = { entryPoints: ['websecure'], rule: rule(tls), service: id, middlewares: ['again'], tls: { certResolver: 'le' } }
      routers[`${id}-to-tls`] = { entryPoints: ['web'], rule: rule(tls), service: id, middlewares: ['https'] }
    }
  }
  const panel = process.env.PANEL_DOMAIN, up = process.env.PANEL_UPSTREAM
  if (panel && up) add('panel', [panel], [`http://${up}`])
  for (const s of db.allServices()) {
    const d = db.liveDeployment(s.id)
    if (!d?.containers.length || !d.port || !d.config.domains.length || !['ACTIVE', 'SLEEPING'].includes(d.status) || d.config.cron) continue
    add(s.id, d.config.domains, d.status === 'SLEEPING' ? [`http://${wakerName}:8080`] : d.containers.map(c => `http://${c}:${d.port}`))
    if (d.status === 'ACTIVE' && d.config.sleep) routers[`${s.id}-wake`] = { entryPoints: ['web'], priority: 100_000, rule: `(${d.config.domains.map(x => `Host(\`${x}\`)`).join(' || ')}) && Header(\`X-Anden-Wake\`, \`${wakeKey()}\`)`, service: s.id, middlewares: ['awake'] }
  }
  const middlewares: any = { awake: { headers: { customRequestHeaders: { 'X-Anden-Wake': '' } } }, again: { retry: { attempts: 3, initialInterval: '100ms' } }, https: { redirectScheme: { scheme: 'https', permanent: true } } }
  return { http: { ...(Object.keys(routers).length ? { routers, services } : {}), middlewares } }
}

let chain: Promise<unknown> = Promise.resolve(), applied = ''
export const reload = (): Promise<void> => {
  const p = chain.then(async () => {
    const cfg = routes(), mark = `v${crypto.createHash('sha256').update(JSON.stringify(cfg)).digest('hex').slice(0, 16)}`
    if (mark === applied) return
    // La marca permite confirmar que Traefik ya usa esta versión antes de apagar la anterior.
    cfg.http.middlewares[mark] = cfg.http.middlewares.again
    await putFile(edgeName, '/', 'next.yml', JSON.stringify(cfg))
    const r = await exec(edgeName, ['sh', '-c', `mv /next.yml /dyn/routes.yml; for i in $(seq 100); do wget -qO /dev/null http://127.0.0.1:8080/api/http/middlewares/${mark}@file 2>/dev/null && exit 0; sleep 0.1; done; exit 1`])
    if (r.code) throw new Error('The proxy did not accept the new routes')
    applied = mark
  })
  chain = p.catch(() => {})
  return p
}

export async function start() {
  await ensureNetwork(coreNet, 0)
  const Cmd = [
    '--entrypoints.web.address=:80', `--entrypoints.web.forwardedHeaders.trustedIPs=${PRIVATE}`, '--entrypoints.web.transport.respondingTimeouts.readTimeout=0',
    // La API y las métricas sólo escuchan dentro del propio contenedor.
    '--entrypoints.traefik.address=127.0.0.1:8080', '--api.insecure=true', '--api.dashboard=false', '--metrics.prometheus=true', '--serverstransport.forwardingtimeouts.idleconntimeout=10s',
    '--providers.file.directory=/dyn', '--providers.providersThrottleDuration=100ms', '--log.level=WARN', '--global.checkNewVersion=false', '--global.sendAnonymousUsage=false',
    ...(TLS === 'auto' ? ['--entrypoints.websecure.address=:443', '--entrypoints.websecure.transport.respondingTimeouts.readTimeout=0', '--certificatesresolvers.le.acme.storage=/data/acme.json', '--certificatesresolvers.le.acme.httpchallenge.entrypoint=web', ...(ACME_EMAIL ? [`--certificatesresolvers.le.acme.email=${ACME_EMAIL}`] : [])] : []),
  ]
  const c = docker.getContainer(edgeName)
  let info = await c.inspect().catch(e => { ignore(404)(e); return null })
  if (info && (info.Config.Image !== IMAGE || !isDeepStrictEqual(info.Config.Cmd, Cmd))) { await removeContainer(edgeName, 2); info = null }
  if (!info) {
    if (!await hasImage(IMAGE)) await pull(IMAGE, () => {})
    await docker.createContainer({
      name: edgeName, Image: IMAGE, Labels: { [LABEL]: '1' }, ExposedPorts: { '80/tcp': {}, '443/tcp': {} },
      Cmd,
      HostConfig: {
        RestartPolicy: { Name: 'always' }, NetworkMode: coreNet, Binds: [`${PREFIX}-edge-data:/data`],
        PortBindings: { '80/tcp': [{ HostPort: String(HTTP_PORT) }], ...(TLS === 'auto' ? { '443/tcp': [{ HostPort: String(HTTPS_PORT) }] } : {}) },
      },
    })
    await putFile(edgeName, '/', 'dyn/routes.yml', '{}')
  }
  if (!info?.State.Running) await c.start()
  for (const e of db.all('SELECT DISTINCT e.id, e.n FROM envs e JOIN services s ON s.env_id=e.id')) await joinEnv(e.id, e.n)
  for (let i = 0; ; i++) try { await reload(); break } catch (e) { if (i > 20) throw e; await new Promise(r => setTimeout(r, 250)) }
}
export async function joinEnv(envId: string, n: number) {
  await ensureNetwork(netName(envId), n)
  await connect(netName(envId), edgeName)
}
export async function dropEnv(envId: string) {
  const net = docker.getNetwork(netName(envId))
  await net.disconnect({ Container: edgeName, Force: true }).catch(ignore(404, 500, 403))
  await net.remove().catch(ignore(404))
}

/** El chequeo sale desde el proxy: prueba la misma ruta que va a usar el tráfico real. */
export async function probe(container: string, port: number, path: string): Promise<boolean> {
  const cmd = path ? ['wget', '-q', '-T', '4', '-O', '/dev/null', `http://${container}:${port}${path}`] : ['nc', '-z', '-w', '2', container, String(port)]
  return (await exec(edgeName, cmd, { timeout: 8000 }).catch(() => ({ code: 1 }))).code === 0
}
