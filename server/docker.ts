import Docker from 'dockerode'
import tar from 'tar-stream'
import { PassThrough, type Readable } from 'node:stream'
import { PREFIX, SUBNET_BASE } from './config.ts'

export const docker = new Docker()
export const LABEL = `${PREFIX}.managed`
export const edgeName = `${PREFIX}-edge`
export const netName = (envId: string) => `${PREFIX}-net-${envId}`
export const volName = (serviceId: string, name: string) => `${PREFIX}-vol-${serviceId}-${name}`
export const imgName = (serviceId: string, dep: string) => `${PREFIX}/${serviceId}:${dep}`

const status = (e: any) => e?.statusCode as number | undefined
export const ignore = (...codes: number[]) => (e: any) => { if (!codes.includes(status(e)!)) throw e }

export async function ensureNetwork(name: string, n: number) {
  try { await docker.getNetwork(name).inspect() } catch (e) {
    ignore(404)(e)
    if (n > 255 * 40) throw new Error('No quedan subredes privadas libres')
    // Subredes chicas propias: el pool por defecto de Docker se agota cerca de las 30 redes.
    const base = `10.${SUBNET_BASE + (n >> 8)}.${n & 255}`
    await docker.createNetwork({ Name: name, Driver: 'bridge', Labels: { [LABEL]: '1' }, IPAM: { Driver: 'default', Config: [{ Subnet: `${base}.0/24`, Gateway: `${base}.1` }] } }).catch(ignore(409)) // otro deploy del mismo entorno la creó recién
  }
}
export async function connect(network: string, container: string) {
  await docker.getNetwork(network).connect({ Container: container }).catch(e => { if (!/already exists/.test(e.message)) throw e })
}

export async function exec(container: string, cmd: string[], o: { env?: string[]; timeout?: number; max?: number } = {}): Promise<{ code: number; out: Buffer; err: string }> {
  const ex = await docker.getContainer(container).exec({ Cmd: cmd, Env: o.env, AttachStdout: true, AttachStderr: true })
  const s = await ex.start({ hijack: true, stdin: false })
  const out = new PassThrough(), err = new PassThrough(), a: Buffer[] = [], b: Buffer[] = []
  let size = 0, tooBig = false
  out.on('data', d => { size += d.length; if (size <= (o.max ?? 20e6)) a.push(d); else { tooBig = true; s.destroy() } })
  err.on('data', d => { if (b.length < 500) b.push(d) })
  docker.modem.demuxStream(s, out, err)
  let timer: NodeJS.Timeout | undefined
  await new Promise<void>((ok, no) => {
    timer = setTimeout(() => { s.destroy(); no(new Error('El comando tardó demasiado')) }, o.timeout ?? 60_000)
    s.on('end', ok); s.on('close', ok); s.on('error', no)
  }).finally(() => clearTimeout(timer))
  if (tooBig) throw new Error('El resultado es demasiado grande')
  return { code: (await ex.inspect()).ExitCode ?? -1, out: Buffer.concat(a), err: Buffer.concat(b).toString() }
}

export async function putFile(container: string, dir: string, name: string, data: Buffer | string, mode = 0o644) {
  const p = tar.pack()
  p.entry({ name, mode }, data as any); p.finalize()
  const chunks: Buffer[] = []
  for await (const c of p) chunks.push(c as Buffer)
  await docker.getContainer(container).putArchive(Buffer.concat(chunks), { path: dir })
}

export async function pull(image: string, log: (s: string) => void) {
  const stream = await docker.pull(image)
  await new Promise<void>((ok, no) => docker.modem.followProgress(stream, (e: any) => e ? no(e) : ok(), (ev: any) => {
    if (ev.error) return
    if (!ev.progressDetail?.current && ev.status) log(`${ev.id ? ev.id + ': ' : ''}${ev.status}\n`)
  }))
}
export const hasImage = (image: string) => docker.getImage(image).inspect().then(i => i, () => null)

export async function removeContainer(id: string, grace = 10) {
  const c = docker.getContainer(id)
  await c.stop({ t: grace }).catch(ignore(304, 404))
  await c.remove({ force: true, v: true }).catch(ignore(404, 409))
}

/** Logs ya demultiplexados, con timestamps. */
export async function logs(id: string, o: { follow: boolean; tail: number }): Promise<{ stream: PassThrough; stop: () => void }> {
  const c = docker.getContainer(id)
  const tty = (await c.inspect()).Config.Tty
  const out = new PassThrough()
  const base = { stdout: true, stderr: true, timestamps: true, tail: o.tail }
  const src: Readable = o.follow
    ? await c.logs({ ...base, follow: true }) as unknown as Readable
    : PassThrough.from([await c.logs({ ...base, follow: false })]) as unknown as Readable
  if (tty) src.pipe(out)
  else { docker.modem.demuxStream(src, out, out); src.on('end', () => out.end()); src.on('close', () => out.end()) }
  src.on('error', () => out.end())
  return { stream: out, stop: () => src.destroy() }
}
