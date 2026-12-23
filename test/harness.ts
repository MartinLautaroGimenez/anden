/** Levanta el panel real contra Docker y recorre el flujo completo. Crea y borra sólo recursos con prefijo propio. */
import { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

export const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-e2e-')), repo = path.join(dir, 'hello'), N = Number(process.env.E2E_N), PREFIX = `andene2e${N}`, EDGE = 18080 + N, PANEL = 14000 + N * 10, TG = PANEL + 1, alerts: string[] = [], fakes: Record<string, (q: { method: string; url: string; body: any; headers: http.IncomingHttpHeaders }) => unknown> = {}
/** Servidor que imita a Telegram, GitHub, Railway, Cloudflare y Anthropic. */
const tg = http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => { const body = b ? JSON.parse(b) : null, k = Object.keys(fakes).find(k => q.url!.startsWith(k)); if (!k) { alerts.push(body.text); return r.end('{}') } const x: any = fakes[k]({ method: q.method!, url: q.url!, body, headers: q.headers }); if (x?.sse) { r.setHeader('content-type', 'text/event-stream'); return r.end(x.sse) } r.statusCode = x === undefined ? 404 : 200; r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(x ?? { message: 'Not Found' })) }) }).listen(TG, '127.0.0.1')
export const inside = (sid: string, cmd: string) => execFileSync('docker', ['exec', execFileSync('docker', ['ps', '-q', '--filter', `label=${PREFIX}.service=${sid}`]).toString().trim().split('\n')[0], 'sh', '-c', cmd]).toString().trim()
export async function backup(sid: string) { const { id } = await api(`/services/${sid}/backups`, 'POST', {}); for (let i = 0; i < 160; i++) { const b = (await api(`/services/${sid}/backups`)).find((x: any) => x.id === id); if (b.status !== 'RUNNING') { assert.equal(b.status, 'DONE', b.error); return b } await sleep(250) } throw new Error('backup timeout') }
export const restore = (b: any, name: string) => api(`/backups/${b.id}/restore`, 'POST', { confirm: name })
export const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a])
export const getCookie = () => cookie
let srv: ChildProcess, out = '', cookie = ''
export async function api(p: string, method = 'GET', body?: unknown): Promise<any> {
  const r = await fetch(`http://127.0.0.1:${PANEL}/api${p}`, { method, headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie')!.split(';')[0]
  const j = await r.json(); if (!r.ok) throw new Error(j.error); return j
}
export const hit = (host: string, p = '/'): Promise<{ status: number; body: string }> => new Promise((ok, no) => http.get({ port: EDGE, host: '127.0.0.1', path: p, headers: { host }, agent: false }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => ok({ status: r.statusCode!, body: b })) }).on('error', no))
export async function done(sid: string, dep: string): Promise<any> {
  for (let i = 0; i < 400; i++) { const d = (await api(`/services/${sid}/deployments`)).find((x: any) => x.id === dep); if (d?.finished) { if (d.status === 'FAILED') console.log(fs.readFileSync(path.join(dir, 'data/logs', `${dep}.build.log`), 'utf8').slice(-2500)); return d } await sleep(250) }
  throw new Error('timeout')
}
export const app = (v: string) => `require('http').createServer((q,r)=>r.end(JSON.stringify({v:'${v}',msg:process.env.MSG,db:process.env.DATABASE_URL,built:require('fs').readFileSync('built.txt','utf8').trim()}))).listen(process.env.PORT)`

before(async () => {
  fs.mkdirSync(repo); execFileSync('git', ['init', '-q', '-b', 'main', repo])
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'hello', scripts: { build: 'echo $MSG > built.txt', start: 'node index.js' } }))
  fs.writeFileSync(path.join(repo, 'index.js'), app('1')); git('add', '.'); git('commit', '-qm', 'first')
  fs.writeFileSync(path.join(dir, 'gitconfig'), `[url "file://${repo}"]\n\tinsteadOf = https://github.com/test/hello\n`)
  srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: { ...process.env, DATA_DIR: path.join(dir, 'data'), ANDEN_PREFIX: PREFIX, PANEL_PORT: String(PANEL), HTTP_PORT: String(EDGE), SUBNET_BASE: String(229 + N * 2), GITHUB_API: `http://127.0.0.1:${TG}/gh`, RAILWAY_API: `http://127.0.0.1:${TG}/railway`, CLOUDFLARE_API: `http://127.0.0.1:${TG}/cf`, ANTHROPIC_BASE_URL: `http://127.0.0.1:${TG}/claude`, SLEEP_MINUTE_MS: '3000', TUNNEL_TOKEN: Buffer.from(JSON.stringify({ a: 'a'.repeat(32), t: '11111111-2222-3333-4444-555555555555', s: 'x' })).toString('base64'), GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_ALLOW_PROTOCOL: 'file:https', POLL_SECONDS: '3', TELEGRAM_API: `http://127.0.0.1:${TG}` } })
  srv.stdout!.on('data', d => out += d); srv.stderr!.on('data', d => { out += d; if (process.env.VERBOSE) process.stderr.write(d) })
  for (let i = 0; i < 100 && !out.includes('inicial'); i++) await sleep(200)
  const code = /inicial: (\w+)/.exec(out)?.[1]; assert.ok(code, out)
  await assert.rejects(api('/projects'), /Iniciá sesión/)
  await assert.rejects(api('/setup', 'POST', { name: 'admin', password: 'una-clave-larga', code: 'nope' }), /Código de configuración/)
  await api('/setup', 'POST', { name: 'admin', password: 'una-clave-larga', code })
})
after(async () => {
  for (const p of await api('/projects').catch(() => [])) await api(`/projects/${p.id}`, 'DELETE', { confirm: p.name }).catch(e => console.error(e))
  srv?.kill(); tg.close(); tg.closeAllConnections(); for (const c of ['edge', 'waker']) try { execFileSync('docker', ['rm', '-fv', `${PREFIX}-${c}`], { stdio: 'pipe' }) } catch { /* no se usó */ }
  const left = execFileSync('docker', ['ps', '-aq', '--filter', `name=${PREFIX}-`]).toString() + execFileSync('docker', ['volume', 'ls', '-q', '--filter', `name=${PREFIX}-vol`]).toString()
  execFileSync('docker', ['network', 'rm', `${PREFIX}-core`]); execFileSync('docker', ['volume', 'rm', '-f', `${PREFIX}-edge-data`])
  fs.rmSync(dir, { recursive: true, force: true }); assert.equal(left, '', 'quedaron recursos sin borrar')
})

