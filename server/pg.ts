/** Lo propio de Postgres en el panel: resumen, consultas lentas, extensiones y credenciales. */
import crypto from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import * as db from './db.ts'
import * as engine from './engine.ts'
import { literal, quote, sql } from './data.ts'
import { bad, references } from './model.ts'
import type { Service } from './types.ts'

const pg = (r: FastifyRequest) => { const s = db.service((r.params as any).id) ?? bad('El servicio no existe'); return s.icon === 'postgres' ? s : bad('Esto sólo está disponible para PostgreSQL') }
const SORT: Record<string, string> = { slow: 'mean_exec_time', calls: 'calls', rows: 'rows' }
const READER = 'anden_lectura'
/** Guarda variables sin dejar un cambio pendiente: la base ya las tiene aplicadas. */
function saveVars(s: Service, set: Record<string, string | null>) {
  const put = (vars: Record<string, string>) => { const v = { ...vars }; for (const [k, x] of Object.entries(set)) if (x === null) delete v[k]; else v[k] = x; return v }
  const now = db.service(s.id)!
  db.saveConfig(s.id, { ...now.config, vars: put(now.config.vars) })
  if (now.deployed) db.saveDeployed(s.id, { ...now.deployed, vars: put(now.deployed.vars) })
}
/** Servicios que usan a éste, directa o indirectamente. */
export function dependents(s: Service): Service[] {
  const all = db.services(s.env_id), hit = new Set([s.id])
  for (let n = 0; n !== hit.size;) { n = hit.size; for (const o of all) if (references(o, all).some(id => hit.has(id))) hit.add(o.id) }
  return all.filter(o => o.id !== s.id && hit.has(o.id))
}
const live = (s: Service) => ['ACTIVE', 'SLEEPING', 'CRASHED'].includes(db.liveDeployment(s.id)?.status ?? '')
const newPassword = () => crypto.randomBytes(24).toString('hex')

export function routes(app: FastifyInstance) {
  app.get('/api/services/:id/pg', async r => {
    const s = pg(r)
    const [v] = (await sql(s, `SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()), current_setting('max_connections'), (SELECT round(100.0*sum(blks_hit)/nullif(sum(blks_hit)+sum(blks_read),0),2) FROM pg_stat_database), pg_database_size(current_database()), current_setting('server_version'), current_setting('shared_preload_libraries'), (SELECT count(*) FROM pg_extension WHERE extname='pg_stat_statements'), (SELECT count(*) FROM pg_roles WHERE rolname='${READER}'), current_setting('ssl')`)).rows
    return { connections: Number(v[0]), max: Number(v[1]), hit: v[2] === null ? null : Number(v[2]), size: Number(v[3]), version: v[4]!.split(' ')[0], stats: !/\bpg_stat_statements\b/.test(v[5] ?? '') ? 'redeploy' : v[6] === '0' ? 'enable' : 'on', reader: v[7] !== '0', ssl: v[8] === 'on', dependents: dependents(s).filter(live).map(x => x.name) }
  })
  app.get('/api/services/:id/pg/queries', async r => {
    const s = pg(r), q = r.query as any, by = SORT[q.by] ?? bad('Orden inválido')
    const schema = (await sql(s, "SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_stat_statements'")).rows[0]?.[0] ?? bad('Falta activar pg_stat_statements')
    return (await sql(s, `SELECT left(query,2000), calls, rows, total_exec_time, mean_exec_time, max_exec_time FROM ${quote(s, schema)}.pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY ${by} DESC LIMIT ${q.all ? 100 : 5}`)).rows.map(x => ({ query: x[0], calls: Number(x[1]), rows: Number(x[2]), total: Number(x[3]), mean: Number(x[4]), max: Number(x[5]) }))
  })
  app.get('/api/services/:id/pg/extensions', async r => (await sql(pg(r), 'SELECT name, coalesce(installed_version, default_version), installed_version IS NOT NULL, comment FROM pg_available_extensions ORDER BY 3 DESC, 1')).rows.map(x => ({ name: x[0], version: x[1], on: x[2] === 't', about: x[3] })))
  app.post('/api/services/:id/pg/extensions', async r => {
    const s = pg(r), { name, on } = r.body as any, n = quote(s, name)
    // Sin CASCADE al quitar: si alguna tabla la usa, Postgres se niega y no se pierde nada.
    await sql(s, on ? `CREATE EXTENSION IF NOT EXISTS ${n} CASCADE` : `DROP EXTENSION ${n}`, true)
    return { ok: true }
  })
  app.post('/api/services/:id/pg/password', async r => {
    const s = pg(r), user = s.config.vars.POSTGRES_USER ?? 'postgres'
    if (!('POSTGRES_PASSWORD' in s.config.vars) || user.includes('${{')) bad('Esta base no usa la variable POSTGRES_PASSWORD, así que su contraseña no se puede cambiar desde acá')
    const pass = newPassword(), use = dependents(s).filter(live)
    await sql(s, `ALTER ROLE ${quote(s, user)} PASSWORD ${literal('postgres', pass)}`, true)
    saveVars(s, { POSTGRES_PASSWORD: pass })
    // Se vuelve a desplegar lo que ya corría, sin sumar cambios pendientes de esos servicios.
    for (const o of use) { const d = db.liveDeployment(o.id)!; engine.enqueue(o, { message: 'Contraseña nueva de ' + s.name, via: 'redeploy', config: d.base, repoFile: d.repoFile, image: d.config.source.type === 'image' ? null : d.image, sha: d.sha, author: d.author }) }
    return { redeployed: use.map(o => o.name) }
  })
  app.post('/api/services/:id/pg/reader', async r => {
    const s = pg(r)
    if ((r.body as any).on) {
      const pass = newPassword()
      await sql(s, `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${READER}') THEN CREATE ROLE ${READER}; END IF; END $$; ALTER ROLE ${READER} LOGIN NOSUPERUSER PASSWORD ${literal('postgres', pass)}; GRANT pg_read_all_data TO ${READER}; ALTER ROLE ${READER} SET default_transaction_read_only=on`, true)
      saveVars(s, { READONLY_USER: READER, READONLY_PASSWORD: pass, READONLY_DATABASE_URL: 'postgresql://${{READONLY_USER}}:${{READONLY_PASSWORD}}@${{ANDEN_PRIVATE_DOMAIN}}:5432/${{POSTGRES_DB}}' })
    } else {
      await sql(s, `DROP ROLE IF EXISTS ${READER}`, true)
      saveVars(s, { READONLY_USER: null, READONLY_PASSWORD: null, READONLY_DATABASE_URL: null })
    }
    return { ok: true }
  })
}
