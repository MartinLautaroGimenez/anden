/** Proxy de entrada: un Caddy que se conecta a la red de cada entorno. */
import { ACME_EMAIL, HTTPS_PORT, HTTP_PORT, PREFIX, TLS } from './config.ts'
import * as db from './db.ts'
import { LABEL, connect, docker, edgeName, ensureNetwork, exec, hasImage, ignore, netName, pull, putFile } from './docker.ts'

const IMAGE = 'caddy:2-alpine'
export const coreNet = `${PREFIX}-core`

function caddyfile(): string {
  const out = [`{
  admin localhost:2019
  servers {
    trusted_proxies static private_ranges
  }
  ${TLS === 'off' ? 'auto_https off' : ''}
  ${ACME_EMAIL && /^[^\s{}"]+@[^\s{}"]+$/.test(ACME_EMAIL) ? `email ${ACME_EMAIL}` : ''}
}`]
  const panel = process.env.PANEL_DOMAIN, up = process.env.PANEL_UPSTREAM
  const site = (d: string) => TLS === 'auto' && !d.endsWith('.localhost') ? d : `http://${d}`
  if (panel && up) out.push(`${site(panel)} {\n  reverse_proxy ${up}\n}`)
  for (const s of db.allServices()) {
    const d = db.liveDeployment(s.id)
    if (!d?.containers.length || !d.port || !d.config.domains.length || d.status !== 'ACTIVE' || d.config.cron) continue
    out.push(`${d.config.domains.map(site).join(', ')} {
  reverse_proxy ${d.containers.map(c => `${c}:${d.port}`).join(' ')} {
    lb_try_duration 5s
    fail_duration 5s
  }
}`)
  }
  out.push(`http:// {\n  respond "There is nothing deployed at this domain." 404\n}`)
  return out.join('\n\n')
}

let chain: Promise<unknown> = Promise.resolve()
export const reload = (): Promise<void> => {
  const p = chain.then(async () => {
    await putFile(edgeName, '/etc/caddy', 'Caddyfile', caddyfile())
    const r = await exec(edgeName, ['caddy', 'reload', '--config', '/etc/caddy/Caddyfile'])
    if (r.code) throw new Error(`Proxy: ${r.err.trim().split('\n').pop()}`)
  })
  chain = p.catch(() => {})
  return p
}

export async function start() {
  await ensureNetwork(coreNet, 0)
  const c = docker.getContainer(edgeName)
  const info = await c.inspect().catch(e => { ignore(404)(e); return null })
  if (!info) {
    if (!await hasImage(IMAGE)) await pull(IMAGE, () => {})
    await docker.createContainer({
      name: edgeName, Image: IMAGE, Labels: { [LABEL]: '1' }, ExposedPorts: { '80/tcp': {}, '443/tcp': {} },
      HostConfig: {
        RestartPolicy: { Name: 'always' }, NetworkMode: coreNet, Binds: [`${PREFIX}-edge-data:/data`],
        PortBindings: { '80/tcp': [{ HostPort: String(HTTP_PORT) }], ...(TLS === 'auto' ? { '443/tcp': [{ HostPort: String(HTTPS_PORT) }] } : {}) },
      },
    })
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
