/** Cliente S3 mínimo (firma V4) para subir, bajar y borrar backups. Sirve para R2, B2, AWS y buckets propios. */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'

export interface S3 { endpoint: string; region: string; bucket: string; key: string; secret: string }
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex')
const mac = (k: crypto.BinaryLike, s: string) => crypto.createHmac('sha256', k).update(s).digest()
const esc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function sign(c: S3, method: string, path: string, host: string, now = new Date()): Record<string, string> {
  const t = now.toISOString().replace(/[-:]|\.\d{3}/g, ''), day = t.slice(0, 8), body = 'UNSIGNED-PAYLOAD', scope = `${day}/${c.region}/s3/aws4_request`
  const canon = [method, path, '', `host:${host}`, `x-amz-content-sha256:${body}`, `x-amz-date:${t}`, '', 'host;x-amz-content-sha256;x-amz-date', body].join('\n')
  const k = mac(mac(mac(mac(`AWS4${c.secret}`, day), c.region), 's3'), 'aws4_request')
  return { host, 'x-amz-date': t, 'x-amz-content-sha256': body, authorization: `AWS4-HMAC-SHA256 Credential=${c.key}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${mac(k, ['AWS4-HMAC-SHA256', t, scope, sha(canon)].join('\n')).toString('hex')}` }
}
async function request(c: S3, method: string, key: string, o: { from?: string; to?: string } = {}) {
  const u = new URL(c.endpoint), path = `${u.pathname.replace(/\/$/, '')}/${esc(c.bucket)}/${key.split('/').map(esc).join('/')}`
  const headers: Record<string, string | number> = sign(c, method, path, u.host)
  if (o.from) { headers['content-length'] = fs.statSync(o.from).size; if (Number(headers['content-length']) > 5e9) throw new Error('Las copias externas pueden pesar hasta 5 GB por backup') }
  const req = (u.protocol === 'http:' ? http : https).request({ host: u.hostname, port: u.port || undefined, method, path, headers, timeout: 120_000 })
  req.on('timeout', () => req.destroy(new Error('El almacenamiento no respondió')))
  const res = new Promise<http.IncomingMessage>((ok, no) => { req.on('response', ok); req.on('error', no) })
  res.catch(() => {})
  if (o.from) await pipeline(fs.createReadStream(o.from), req).catch(async e => { await res; throw e }); else req.end()
  const r = await res
  if (o.to && r.statusCode === 200) return pipeline(r, fs.createWriteStream(o.to, { mode: 0o600 }))
  let text = ''; for await (const x of r) if (text.length < 4000) text += x
  if (r.statusCode! >= 300 && !(method === 'DELETE' && r.statusCode === 404)) throw new Error(`Almacenamiento: ${/<Message>(.*?)<\/Message>/.exec(text)?.[1] ?? `error ${r.statusCode}`}`)
}
export const upload = (c: S3, key: string, file: string) => request(c, 'PUT', key, { from: file })
export const download = (c: S3, key: string, file: string) => request(c, 'GET', key, { to: file })
export const remove = (c: S3, key: string) => request(c, 'DELETE', key)
