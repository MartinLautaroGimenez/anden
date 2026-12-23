/** Consultas y edición de tablas. Corre dentro del contenedor de la base: no hace falta exponer puertos. */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import * as db from './db.ts'
import { exec } from './docker.ts'
import { bad } from './model.ts'
import type { Service } from './types.ts'

const svc = (r: FastifyRequest) => db.service((r.params as any).id) ?? bad('El servicio no existe')
export const running = (s: Service) => { const d = db.liveDeployment(s.id); return d?.status === 'ACTIVE' && d.containers[0] ? d : bad(d?.status === 'SLEEPING' ? 'El servicio está dormido. Primero despertalo.' : 'El servicio no está corriendo') }
type Cell = string | null
const NULL = '\u0001null'
function csv(t: string): Cell[][] {
  const rows: Cell[][] = []; let row: Cell[] = [], cur = '', q = false
  const end = () => { row.push(cur === NULL ? null : cur); cur = '' }
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++ } else q = false } else cur += ch }
    else if (ch === '"') q = true
    else if (ch === ',') end()
    else if (ch === '\n') { end(); rows.push(row); row = [] }
    else cur += ch
  }
  return rows
}
export async function sql(s: Service, q: string, write = false): Promise<{ columns: string[]; rows: Cell[][] }> {
  const c = running(s).containers[0]
  let r: Awaited<ReturnType<typeof exec>>, rows: Cell[][]
  if (s.icon === 'postgres') {
    r = await exec(c, ['sh', '-c', 'psql -X -q -v ON_ERROR_STOP=1 --csv -P null="$N" -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$Q"'], { env: [`Q=${q}`, `N=${NULL}`, `PGOPTIONS=-c statement_timeout=30000 -c standard_conforming_strings=on${write ? '' : ' -c default_transaction_read_only=on'}`], max: 5e6 })
    rows = csv(String(r.out))
  } else if (s.icon === 'mysql') {
    r = await exec(c, ['sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --batch --default-character-set=utf8mb4 -h 127.0.0.1 -u root "$MYSQL_DATABASE" -e "$Q"'], { env: [`Q=${write ? '' : 'SET SESSION TRANSACTION READ ONLY; '}${q}`], max: 5e6 })
    const un = (x: string) => x === 'NULL' ? null : x.replace(/\\([ntr0\\])/g, (_, k) => ({ n: '\n', t: '\t', r: '\r', 0: '\0', '\\': '\\' } as any)[k])
    rows = String(r.out).split('\n').slice(0, -1).map((l, i) => l.split('\t').map(x => i ? un(x) : x))
  } else return bad('Sólo se pueden explorar datos de PostgreSQL y MySQL')
  if (r.code) bad(r.err.trim() || 'La consulta falló')
  return { columns: (rows[0] ?? []) as string[], rows: rows.slice(1, 501) }
}
const quote = (s: Service, n: unknown) => { if (typeof n !== 'string' || !n || n.includes('\0') || n.length > 128) return bad('Nombre inválido'); return s.icon === 'mysql' ? `\`${n.replaceAll('`', '``')}\`` : `"${n.replaceAll('"', '""')}"` }
/** Con standard_conforming_strings alcanza con duplicar comillas; MySQL además interpreta la barra invertida. */
export const literal = (icon: string, v: unknown): string => {
  if (v === null) return 'NULL'
  if (typeof v !== 'string' || v.length > 100_000 || v.includes('\0')) return bad('Valor inválido')
  return `'${(icon === 'mysql' ? v.replaceAll('\\', '\\\\') : v).replaceAll("'", "''")}'`
}
async function keys(s: Service, schema: string, table: string): Promise<string[]> {
  const l = (v: string) => literal(s.icon, v)
  return (await sql(s, `SELECT k.column_name FROM information_schema.table_constraints c JOIN information_schema.key_column_usage k ON k.constraint_name=c.constraint_name AND k.table_schema=c.table_schema AND k.table_name=c.table_name WHERE c.constraint_type='PRIMARY KEY' AND c.table_schema=${l(schema)} AND c.table_name=${l(table)} ORDER BY k.ordinal_position`)).rows.map(r => r[0]!)
}
export function routes(app: FastifyInstance) {
  app.get('/api/services/:id/tables', async r => {
    const s = svc(r)
    return (await sql(s, `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema ${s.icon === 'mysql' ? '= DATABASE()' : "NOT IN ('pg_catalog','information_schema')"} ORDER BY 1,2`)).rows.map(([schema, name]) => ({ schema, name }))
  })
  app.get('/api/services/:id/rows', async r => {
    const s = svc(r), q = r.query as any, k = await keys(s, String(q.schema), String(q.table)), t = `${quote(s, q.schema)}.${quote(s, q.table)}`
    const res = await sql(s, `SELECT * FROM ${t}${k.length ? ` ORDER BY ${k.map(x => quote(s, x)).join(',')}` : ''} LIMIT 100 OFFSET ${Math.max(0, Math.floor(Number(q.offset)) || 0)}`)
    // Una tabla vacía no devuelve encabezados en MySQL.
    if (!res.columns.length) res.columns = (await sql(s, `SELECT column_name FROM information_schema.columns WHERE table_schema=${literal(s.icon, String(q.schema))} AND table_name=${literal(s.icon, String(q.table))} ORDER BY ordinal_position`)).rows.map(x => x[0]!)
    return { ...res, keys: k }
  })
  app.post('/api/services/:id/rows', async r => {
    const s = svc(r), { schema, table, action, key, values } = r.body as any, t = `${quote(s, schema)}.${quote(s, table)}`, set = Object.entries(values ?? {})
    if (action === 'insert') {
      await sql(s, set.length ? `INSERT INTO ${t} (${set.map(([k]) => quote(s, k)).join(',')}) VALUES (${set.map(([, v]) => literal(s.icon, v)).join(',')})` : `INSERT INTO ${t} ${s.icon === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES'}`, true)
      return { ok: true }
    }
    const k = await keys(s, schema, table)
    if (!k.length) bad('Esta tabla no tiene clave primaria, así que sus filas no se pueden editar acá. Usá una consulta SQL.')
    const where = k.map(c => `${quote(s, c)}=${literal(s.icon, key?.[c] ?? bad('Falta la clave'))}`).join(' AND ')
    if (!(await sql(s, `SELECT 1 FROM ${t} WHERE ${where}`)).rows.length) bad('Esa fila ya no existe. Actualizá la tabla.')
    if (action === 'update' && set.length) await sql(s, `UPDATE ${t} SET ${set.map(([c, v]) => `${quote(s, c)}=${literal(s.icon, v)}`).join(',')} WHERE ${where}`, true)
    else if (action === 'delete') await sql(s, `DELETE FROM ${t} WHERE ${where}`, true)
    else bad('Acción inválida')
    return { ok: true }
  })
  app.post('/api/services/:id/sql', async r => { const { query } = r.body as any; if (typeof query !== 'string' || !query.trim() || query.length > 50_000) bad('Escribí una consulta'); return sql(svc(r), query, true) })
}
