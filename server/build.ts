import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DATA, GIT_PROTOCOLS, RAILPACK_VERSION } from './config.ts'
import { tokenFor } from './github.ts'
import { inRepo } from './repofile.ts'
import type { Config } from './types.ts'

type Log = (s: string) => void

function sh(cmd: string, args: string[], o: { cwd?: string; env?: Record<string, string>; log?: Log; timeout?: number } = {}): Promise<string> {
  return new Promise((ok, no) => {
    const p = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...o.env } as any, stdio: ['ignore', 'pipe', 'pipe'], timeout: o.timeout ?? 30 * 60_000 })
    let out = '', err = ''
    p.stdout.on('data', d => { if (out.length < 5e6) out += d; o.log?.(String(d)) })
    p.stderr.on('data', d => { err = (err + d).slice(-4000); o.log?.(String(d)) })
    p.on('error', e => no((e as any).code === 'ENOENT' ? new Error(`${cmd} no está instalado en este servidor`) : e))
    p.on('close', c => c === 0 ? ok(out) : no(new Error(o.log ? `${cmd} terminó con código ${c}` : err.trim().split('\n').slice(-3).join('\n') || `${cmd} terminó con código ${c}`)))
  })
}

/** El token viaja por variables de entorno: no aparece en la URL, en argv ni en los logs. */
export async function gitEnv(repo: string): Promise<Record<string, string>> {
  const e: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: GIT_PROTOCOLS }
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(\.git)?$/.exec(repo), token = m && await tokenFor(m[1])
  if (token) Object.assign(e, {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  })
  return e
}
export async function remoteHead(repo: string, branch: string): Promise<string | null> {
  const out = await sh('git', ['ls-remote', '--', repo, branch ? `refs/heads/${branch}` : 'HEAD'], { env: await gitEnv(repo), timeout: 30_000 })
  return out.split(/\s/)[0] || null
}
export interface Checkout { dir: string; sha: string | null; message: string | null; author: string | null; changed: string[] | null; /** Dockerfile con otro nombre, definido en railway.json. */ dockerfile?: string | null }
export async function clone(repo: string, branch: string, prev: string | null, log: Log): Promise<Checkout> {
  const env = await gitEnv(repo), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-src-'))
  try {
    log(`Clonando ${repo}${branch ? ` (${branch})` : ''}\n`)
    await sh('git', ['clone', '--quiet', '--depth', '50', '--single-branch', ...(branch ? ['--branch', branch] : []), '--', repo, dir], { env, timeout: 300_000 })
    const git = (...a: string[]) => sh('git', ['-C', dir, ...a], { env })
    if (fs.existsSync(path.join(dir, '.gitmodules'))) await git('submodule', 'update', '--init', '--recursive', '--depth', '1')
    const [sha, author, message] = (await git('log', '-1', '--format=%H%n%an%n%s')).split('\n')
    const changed = prev ? await git('diff', '--name-only', prev, sha).then(s => s.split('\n').filter(Boolean), () => null) : null
    fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true })
    return { dir, sha, author, message, changed }
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e }
}
export const uploadFile = (sid: string) => path.join(DATA, 'uploads', `${sid}.tgz`)
export async function unpack(sid: string): Promise<Checkout> {
  const file = uploadFile(sid)
  if (!fs.existsSync(file)) throw new Error('Todavía no se subió nada. Ejecutá el comando que aparece en Ajustes desde la carpeta de tu proyecto.')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-src-'))
  try { await sh('tar', ['-xzf', file, '-C', dir, '--no-same-owner']) } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e }
  return { dir, sha: null, message: null, author: null, changed: null }
}
/** Como .gitignore: para cada archivo manda el último patrón que coincide. */
export const watchMatches = (watch: string[], changed: string[]) => changed.some(f => {
  let hit = false
  for (const raw of watch) {
    const neg = raw.startsWith('!'), g = raw.slice(neg ? 1 : 0).replace(/^\//, '').replace(/\/$/, '')
    if (path.matchesGlob(f, g) || path.matchesGlob(f, `${g}/**`)) hit = !neg
  }
  return hit
})

/* ---------- Detección y Dockerfile automático ---------- */
const STATIC_CADDY = `RUN printf '%s\\n' '{' ' admin off' ' auto_https off' '}' ':{$PORT:3000} {' ' root * /srv' ' encode gzip' ' try_files {path} {path}.html {path}/index.html /index.html' ' file_server' '}' > /etc/caddy/Caddyfile`
const RUN = 'RUN --mount=type=secret,id=env,target=/run/anden.env'
const withEnv = (c: string) => `${RUN} set -a; . /run/anden.env; set +a; ${c}`

export function detect(dir: string, c: Config): { name: string; dockerfile: string } | null {
  const has = (f: string) => fs.existsSync(path.join(dir, f))
  const read = (f: string) => has(f) ? fs.readFileSync(path.join(dir, f), 'utf8') : ''
  const line = (s: string) => s.replace(/\s*\r?\n\s*/g, ' && ')
  const procfile = /^web:\s*(.+)$/m.exec(read('Procfile'))?.[1]
  const cmd = (d: string) => `CMD ["/bin/sh","-c",${JSON.stringify(procfile ?? d)}]`
  const isStatic = c.builder === 'static'

  if (has('package.json')) {
    let pkg: any
    try { pkg = JSON.parse(read('package.json')) } catch { throw new Error('package.json no es un JSON válido') }
    const bun = has('bun.lock') || has('bun.lockb'), pnpm = has('pnpm-lock.yaml'), yarn = has('yarn.lock'), scripts = pkg.scripts ?? {}
    const node = /(\d{2})/.exec(String(pkg.engines?.node ?? '') || read('.nvmrc') || read('.node-version'))?.[1] ?? '24'
    const pm = bun ? 'bun' : pnpm ? 'pnpm' : yarn ? 'yarn' : 'npm'
    const install = bun ? 'bun install --frozen-lockfile' : pnpm ? 'npm i -g pnpm@10 && pnpm install --frozen-lockfile' : yarn ? 'yarn install --frozen-lockfile || yarn install' : has('package-lock.json') ? 'npm ci' : 'npm install'
    const build = c.build ? line(c.build) : scripts.build ? `${pm} run build` : ''
    const deps = { ...pkg.dependencies, ...pkg.devDependencies }
    const start = scripts.start ? `${pm} run start` : pkg.main && has(pkg.main) ? `node ${JSON.stringify(pkg.main)}` : ['server.js', 'index.js', 'app.js'].find(has)?.replace(/^/, 'node ')
    const head = `FROM ${bun ? 'oven/bun:1' : `node:${node}-bookworm-slim`} AS app\nWORKDIR /app\nARG ANDEN_ENV_HASH\nCOPY . .\n${withEnv(`NODE_ENV=development; ${install}`)}\n${build ? withEnv(build) + '\n' : ''}`
    if (isStatic || (!start && !c.start && !procfile && build)) {
      const out = c.outputDir || (deps['react-scripts'] ? 'build' : deps.next ? 'out' : 'dist')
      return { name: `${bun ? 'bun' : 'node'} · estático`, dockerfile: `${head}FROM caddy:2-alpine\n${STATIC_CADDY}\nCOPY --from=app ${JSON.stringify(['/app/' + out, '/srv'])}\n` }
    }
    if (!start && !c.start && !procfile) throw new Error('No se encontró cómo arrancar la app. Agregá un script "start" en package.json o definí un comando de arranque propio.')
    return { name: bun ? 'bun' : `node@${node}`, dockerfile: `${head}ENV NODE_ENV=production\n${cmd(start ?? 'true')}\n` }
  }
  if (!isStatic && (has('requirements.txt') || has('pyproject.toml'))) {
    const req = (read('requirements.txt') + read('pyproject.toml')).toLowerCase()
    const file = ['main.py', 'app.py', 'server.py', 'bot.py'].find(has), mod = file?.replace('.py', '')
    const start = has('manage.py') ? 'python manage.py runserver 0.0.0.0:${PORT:-3000}' : mod && req.includes('fastapi') ? `python -m uvicorn ${mod}:app --host 0.0.0.0 --port \${PORT:-3000}` : mod && req.includes('gunicorn') ? `gunicorn ${mod}:app -b 0.0.0.0:\${PORT:-3000}` : file && `python ${file}`
    if (!start && !c.start && !procfile) throw new Error('No se encontró cómo arrancar la app. Agregá un Procfile o definí un comando de arranque propio.')
    const ver = /^(\d+\.\d+)/.exec(read('.python-version').trim())?.[1] ?? '3.13'
    return { name: `python@${ver}`, dockerfile: `FROM python:${ver}-slim\nWORKDIR /app\nENV PYTHONUNBUFFERED=1\nARG ANDEN_ENV_HASH\nCOPY . .\n${withEnv(`pip install --no-cache-dir ${has('requirements.txt') ? '-r requirements.txt' : '.'}`)}\n${c.build ? withEnv(line(c.build)) + '\n' : ''}${cmd(start || 'true')}\n` }
  }
  if (!isStatic && has('go.mod')) {
    const ver = /^go (\d+\.\d+)/m.exec(read('go.mod'))?.[1] ?? '1'
    return { name: `go@${ver}`, dockerfile: `FROM golang:${ver} AS b\nWORKDIR /app\nARG ANDEN_ENV_HASH\nCOPY . .\n${withEnv(c.build ? line(c.build) : 'CGO_ENABLED=0 go build -o /out/app .')}\nFROM alpine:3\nWORKDIR /app\nCOPY --from=b /app .\nCOPY --from=b /out* /out/\nCMD ["/out/app"]\n` }
  }
  const root = c.outputDir || '.'
  if (isStatic || has('index.html') || has(path.join(root, 'index.html')))
    return { name: 'static', dockerfile: `FROM caddy:2-alpine\n${STATIC_CADDY}\nCOPY ${JSON.stringify([root + '/', '/srv/'])}\n` }
  return null
}

const RESERVED = /^(PATH|HOME|USER|SHELL|PWD|TMPDIR|LD_.*|DOCKER_.*|BUILDX_.*|BUILDKIT_.*|NODE_OPTIONS|SSL_.*|HTTPS?_PROXY|NO_PROXY)$/i

export async function build(co: Checkout, c: Config, vars: Record<string, string>, image: string, log: Log): Promise<void> {
  const root = fs.realpathSync(co.dir), wanted = path.join(root, c.rootDir)
  if (!fs.existsSync(wanted)) throw new Error(`La carpeta raíz "${c.rootDir}" no existe en el repositorio`)
  const ctx = fs.realpathSync(wanted)
  if (ctx !== root && !ctx.startsWith(root + path.sep)) throw new Error('La carpeta raíz apunta fuera del repositorio')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-build-'))
  try {
    const args = ['buildx', 'build', '--load', '--progress', 'plain', '-t', image], env: Record<string, string> = {}
    const own = (co.dockerfile && inRepo(root, [c.rootDir, ''], co.dockerfile)) || path.join(ctx, co.dockerfile || 'Dockerfile')
    const useDocker = c.builder === 'dockerfile' || (c.builder === 'auto' && fs.existsSync(own))
    const auto = useDocker || c.builder === 'railpack' ? null : detect(ctx, c)
    if (useDocker) {
      if (!fs.existsSync(own)) throw new Error(co.dockerfile ? `${co.dockerfile} no está en el repositorio` : 'No hay un Dockerfile en la carpeta raíz')
      log(`Usando ${co.dockerfile || 'Dockerfile'}\n`)
      // Sólo se pasan las variables que el Dockerfile declara con ARG.
      const declared = new Set([...fs.readFileSync(own, 'utf8').matchAll(/^\s*ARG\s+(\w+)/gim)].map(m => m[1]))
      for (const [k, v] of Object.entries(vars)) if (declared.has(k) && !RESERVED.test(k)) { env[k] = v; args.push('--build-arg', k) }
      args.push('-f', own)
    } else if (auto) {
      log(`Detectado: ${auto.name}\n`)
      const envFile = path.join(tmp, 'env'), df = path.join(tmp, 'Dockerfile')
      const body = Object.entries(vars).filter(([k]) => !RESERVED.test(k)).map(([k, v]) => `${k}='${v.replaceAll("'", `'\\''`)}'`).join('\n') + '\n'
      fs.writeFileSync(envFile, body, { mode: 0o600 }); fs.writeFileSync(df, auto.dockerfile)
      args.push('--secret', `id=env,src=${envFile}`, '--build-arg', `ANDEN_ENV_HASH=${crypto.createHash('sha256').update(body).digest('hex')}`, '-f', df)
    } else {
      log('Usando Railpack\n')
      const plan = path.join(tmp, 'plan.json'), names = Object.keys(vars).filter(k => !RESERVED.test(k))
      for (const k of names) env[k] = vars[k]
      // Códigos de salida según la guía de Railpack: 75 = falla transitoria, conviene reintentar.
      const prepare = () => sh('railpack', ['prepare', ctx, '--plan-out', plan, ...names.flatMap(k => ['--env', k]), ...(c.build ? ['--build-cmd', c.build] : []), ...(c.start ? ['--start-cmd', c.start] : [])], { env, log })
      await prepare().catch(e => /código 75$/.test(e.message) ? prepare() : Promise.reject(e))
      const hash = crypto.createHash('sha256').update(JSON.stringify(names.map(k => [k, vars[k]]))).digest('hex')
      args.push('--build-arg', `BUILDKIT_SYNTAX=ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`, '--build-arg', `secrets-hash=${hash}`, ...names.flatMap(k => ['--secret', `id=${k},env=${k}`]), '-f', plan)
    }
    await sh('docker', [...args, ctx], { env, log })
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
}
