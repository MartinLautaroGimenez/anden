/** Archivos dentro del contenedor y búsqueda en los logs de todo un entorno. */
import path from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import tar from 'tar-stream'
import * as db from './db.ts'
import { running } from './data.ts'
import { docker, exec, logs, putFile } from './docker.ts'
import { bad } from './model.ts'

const MAX = 100e6
const svc = (r: FastifyRequest) => db.service((r.params as any).id) ?? bad('El servicio no existe')
const clean = (p: unknown) => typeof p === 'string' && p.startsWith('/') && p.length < 1000 && !/[\0\r\n]/.test(p) ? path.posix.normalize(p) : bad('Ruta inválida')
export function routes(app: FastifyInstance) {
  app.get('/api/services/:id/fs', async r => {
    const c = running(svc(r)).containers[0], dir = clean((r.query as any).path)
    const x = await exec(c, ['sh', '-c', 'cd -- "$P" && for f in * .[!.]*; do [ -e "$f" ] || [ -L "$f" ] || continue; [ -d "$f" ] && t=d || t=f; printf "%s\\t%s\\t%s\\n" "$t" "$(stat -c "%s" -- "$f" 2>/dev/null)" "$f"; done | head -n 2000'], { env: [`P=${dir}`], max: 2e6 }).catch(() => bad('Este contenedor no tiene una consola para leer sus archivos'))
    if (x.code) bad(/not found|no such file.*sh/i.test(x.err) ? 'Este contenedor no tiene una consola para leer sus archivos' : 'No se pudo abrir esa carpeta')
    return String(x.out).split('\n').filter(Boolean).map(l => { const [t, size, ...n] = l.split('\t'); return { dir: t === 'd', size: Number(size) || 0, name: n.join('\t') } }).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
  })
  app.get('/api/services/:id/fs/file', async (r, rep) => {
    const c = running(svc(r)).containers[0], p = clean((r.query as any).path)
    const src = await docker.getContainer(c).getArchive({ path: p }).catch(() => bad('El archivo no existe')) as NodeJS.ReadableStream & { destroy(): void }
    const data = await new Promise<Buffer>((ok, no) => {
      const ex = tar.extract(), fail = (m: string) => { src.destroy(); no(Object.assign(new Error(m), { statusCode: 400 })) }
      ex.on('entry', (h, s) => {
        if (h.type !== 'file') return fail(h.type === 'directory' ? 'Es una carpeta' : 'No es un archivo común')
        if ((h.size ?? 0) > MAX) return fail('Desde el panel se pueden bajar archivos de hasta 100 MB')
        const b: Buffer[] = []; s.on('data', x => { b.push(x as Buffer) }); s.on('end', () => { ok(Buffer.concat(b)); src.destroy() })
      })
      ex.on('error', no); src.on('error', no); src.pipe(ex)
    })
    return rep.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.posix.basename(p))}`).type('application/octet-stream').send(data)
  })
  app.put('/api/services/:id/fs/file', { bodyLimit: MAX }, async r => {
    const c = running(svc(r)).containers[0], p = clean((r.query as any).path), b: Buffer[] = []; let n = 0
    for await (const x of r.body as any) { n += x.length; if (n > MAX) bad('Desde el panel se pueden subir archivos de hasta 100 MB'); b.push(x) }
    await putFile(c, path.posix.dirname(p), path.posix.basename(p), Buffer.concat(b)).catch(() => bad('No se pudo guardar el archivo en esa carpeta'))
    return { ok: true }
  })
  app.get('/api/envs/:id/logs', async r => {
    const e = db.env((r.params as any).id) ?? bad('El entorno no existe'), { q = '', minutes } = r.query as any, low = String(q).trim().toLowerCase(), from = Date.now() - Math.min(10080, Math.max(1, Number(minutes) || 15)) * 60_000
    const all = await Promise.all(db.services(e.id).flatMap(s => (db.liveDeployment(s.id)?.containers ?? []).map(async c => {
      const l = await logs(c, { follow: false, tail: 5000 }).catch(() => null); if (!l) return []
      const b: Buffer[] = []; for await (const x of l.stream) b.push(x as Buffer)
      return Buffer.concat(b).toString().split('\n').flatMap(t => { const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/.exec(t), ts = m ? Date.parse(m[1]) : 0; return m && ts >= from && m[2] && (!low || `${s.name} ${m[2]}`.toLowerCase().includes(low)) ? [{ ts, service: s.id, name: s.name, text: m[2].slice(0, 4000) }] : [] })
    })))
    return all.flat().sort((a, b) => a.ts - b.ts).slice(-500)
  })
}
