import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
process.env.E2E_N = '3'
const { api, PANEL, EDGE, fakes, done, getCookie, hit } = await import('./harness.ts')

const until = async (f: () => Promise<boolean>, what: string, n = 160) => { for (let i = 0; i < n; i++) { if (await f().catch(() => false)) return; await sleep(250) } assert.fail(what) }
const post = (host: string, body: string): Promise<{ status: number; body: string }> => new Promise((ok, no) => { const q = http.request({ port: EDGE, host: '127.0.0.1', path: '/eco?a=1', method: 'POST', headers: { host }, agent: false }, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => ok({ status: r.statusCode!, body: b })) }); q.on('error', no); q.end(body) })
const ECO = `const s=Bun.serve({port:process.env.PORT,async fetch(q,srv){if(srv.upgrade(q))return;const u=new URL(q.url);if(u.pathname==='/lento'){await Bun.sleep(9000)}return new Response(q.method+' '+u.pathname+u.search+' '+(await q.text()).length+' '+q.headers.get('host')+' '+(q.headers.get('x-anden-wake')||'-'),{headers:[['set-cookie','a=1'],['set-cookie','b=2']]})},websocket:{message(w,m){w.send(m)}}})`

test('asistente', { concurrency: 4 }, async t => {
  await Promise.all([
    t.test('dormir y despertar', async () => {
      const p = await api('/projects', 'POST', { create: { type: 'function', code: ECO } }), [s] = p.created, st = async () => (await api(`/envs/${p.env}`)).services[0].status
      await api(`/services/${s}`, 'PATCH', { config: { sleep: 1 } }); const host = (await api(`/envs/${p.env}`)).services[0].config.domains[0]
      assert.equal((await done(s, (await api(`/envs/${p.env}/deploy`, 'POST')).deployed[0])).status, 'ACTIVE')
      // Un pedido en curso y un WebSocket abierto cuentan como uso aunque duren más que el plazo.
      const slow = hit(host, '/lento'); await sleep(8000); assert.equal(await st(), 'ACTIVE'); assert.equal((await slow).status, 200)
      const w = await new Promise<any>((ok, no) => http.request({ port: EDGE, host: '127.0.0.1', agent: false, headers: { host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16, 1).toString('base64') } }).on('upgrade', (_, k) => ok(k)).on('response', r => no(new Error(`websocket ${r.statusCode}`))).on('error', no).end())
      await sleep(15_000); assert.equal(await st(), 'ACTIVE', 'se durmió con un WebSocket abierto'); w.destroy()
      await until(async () => await st() === 'SLEEPING', 'no se durmió')
      const body = 'x'.repeat(300_000), r = await Promise.all([post(host, body), ...Array.from({ length: 8 }, () => hit(host, '/v'))])
      assert.deepEqual(r[0], { status: 200, body: `POST /eco?a=1 300000 ${host} -` }); assert.ok(r.slice(1).every(x => x.status === 200 && x.body === `GET /v 0 ${host} -`), JSON.stringify(r.slice(1)))
      await until(async () => await st() === 'ACTIVE', 'no quedó despierto', 20)
      // Visitas constantes mientras se duerme y se despierta varias veces: ninguna puede fallar.
      await until(async () => await st() === 'SLEEPING', 'no se volvió a dormir'); const d = (await api(`/services/${s}/deployments`))[0]
      await sleep(1500); await api(`/deployments/${d.id}/wake`, 'POST'); assert.equal(await st(), 'ACTIVE')
      let bad = 0, naps = 0; for (let i = 0; i < 5; i++) { await sleep(3000 + i * 400); if (await st() === 'SLEEPING') naps++; if ((await hit(host, '/v')).status !== 200) bad++ } assert.equal(bad, 0, `fallaron ${bad} visitas (${naps} siestas)`)
      await until(async () => await st() === 'SLEEPING', 'no se durmió otra vez'); await api(`/services/${s}`, 'PATCH', { config: { vars: { A: '1' } } })
      assert.equal((await done(s, (await api(`/envs/${p.env}/deploy`, 'POST')).deployed[0])).status, 'ACTIVE'); assert.equal((await hit(host, '/v')).status, 200)
    }),
    t.test('dominios en Cloudflare', async () => {
      const T = '11111111-2222-3333-4444-555555555555.cfargotunnel.com', ok = (result: unknown) => ({ success: true, result })
      let recs: any[] = [{ id: 'r1', type: 'A', name: 'ajeno.ejemplo.com', content: '1.2.3.4', comment: null, proxied: false }, { id: 'r2', type: 'MX', name: 'ejemplo.com', content: 'mail', comment: null }], conf: any = { ingress: [{ hostname: 'casa.ejemplo.com', service: 'http://10.0.0.5:8123', originRequest: { noTLSVerify: true } }, { service: 'http_status:404' }], 'warp-routing': { enabled: true } }
      fakes['/cf/'] = q => {
        if (q.headers.authorization !== 'Bearer token_cloudflare_de_prueba') return { success: false, errors: [{ message: 'Invalid API Token' }] }
        const u = q.url.slice(3)
        if (u.startsWith('/zones?')) return ok([{ id: 'z1', name: 'ejemplo.com' }])
        if (u.endsWith('/configurations')) { if (q.method === 'PUT') conf = q.body.config; return ok({ config: conf, source: 'cloudflare' }) }
        const id = /dns_records\/(\w+)$/.exec(u)?.[1]
        if (q.method === 'DELETE') { recs = recs.filter(r => r.id !== id); return ok({}) }
        if (q.method === 'POST') { recs.push({ id: `n${recs.length}`, ...q.body }); return ok({}) }
        return ok(recs)
      }
      const p = await api('/projects', 'POST', { create: { type: 'image', image: 'traefik/whoami' } }), [s] = p.created
      await assert.rejects(api('/cloudflare', 'PUT', { token: 'otro_token_que_no_sirve' }), /Invalid API Token/); assert.equal((await api('/cloudflare')).connected, false)
      await api('/cloudflare', 'PUT', { token: 'token_cloudflare_de_prueba' })
      await api(`/services/${s}`, 'PATCH', { config: { domains: ['app.ejemplo.com', 'ajeno.ejemplo.com', 'otra.com'] } }); assert.equal((await done(s, (await api(`/envs/${p.env}/deploy`, 'POST')).deployed[0])).status, 'ACTIVE')
      await api('/cloudflare/sync', 'POST'); const c = await api('/cloudflare'), of = (d: string) => c.domains.find((x: any) => x.domain === d)
      assert.ok(of('app.ejemplo.com').ok); assert.match(of('ajeno.ejemplo.com').text, /no lo modificó/); assert.match(of('otra.com').text, /no está en la cuenta de Cloudflare/)
      const mine = recs.find(r => r.name === 'app.ejemplo.com'); assert.deepEqual([mine.type, mine.content, mine.proxied], ['CNAME', T, true]); assert.equal(recs.find(r => r.id === 'r1').content, '1.2.3.4')
      assert.deepEqual(conf.ingress.at(-1), { service: 'http_status:404' }); assert.ok(conf.ingress.some((x: any) => x.hostname === 'casa.ejemplo.com' && x.originRequest.noTLSVerify)); assert.ok(conf['warp-routing'].enabled); assert.equal(conf.ingress[0].hostname, 'ajeno.ejemplo.com')
      assert.equal((await hit('app.ejemplo.com')).status, 200)
      await api(`/services/${s}`, 'PATCH', { config: { domains: [] } }); await done(s, (await api(`/envs/${p.env}/deploy`, 'POST')).deployed[0]); await api('/cloudflare/sync', 'POST')
      assert.deepEqual(recs.map(r => r.id), ['r1', 'r2']); assert.deepEqual(conf.ingress.map((x: any) => x.hostname), ['casa.ejemplo.com', undefined])
    }),
    t.test('servidor MCP', async () => {
      const url = new URL(`http://127.0.0.1:${PANEL}/mcp`), open = async (token: string) => { const c = new Client({ name: 'prueba', version: '1' }); await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } })); return c }
      assert.equal((await fetch(url, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 401); assert.equal((await fetch(url, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', cookie: getCookie() } })).status, 401)
      const ro = await open((await api('/tokens', 'POST', { name: 'lectura' })).token), names = (await ro.listTools()).tools.map(x => x.name); assert.ok(names.includes('get_logs') && !names.includes('deploy') && !names.includes('update_service')); await ro.close()
      const { token } = await api('/tokens', 'POST', { name: 'total', write: true }), c = await open(token), call = async (name: string, args: object = {}) => { const r: any = await c.callTool({ name, arguments: args as any }); if (r.isError) throw new Error(r.content[0].text); return JSON.parse(r.content[0].text) }
      assert.ok(!(await c.listTools()).tools.some(x => /delete|remove/.test(x.name)))
      const { env_id } = await call('create_project', { name: 'desde-mcp' }), [pg] = await call('create_service', { env_id, type: 'template', template: 'postgres' }), [fn] = await call('create_service', { env_id, type: 'function', name: 'api', code: "console.log('conecta a',process.env.DB,process.env.CLAVE);Bun.serve({port:process.env.PORT,fetch:()=>new Response('hola')})" })
      const u = await call('update_service', { service_id: fn.id, set: { DB: '${{Postgres.DATABASE_URL}}', NOTA: 'valor-visible' }, generate: ['CLAVE'] }); assert.deepEqual(u.variables, { DB: '${{Postgres.DATABASE_URL}}', NOTA: '(hidden)', CLAVE: '(hidden)' })
      await assert.rejects(call('update_service', { service_id: fn.id, settings: { inventado: 1 } })); assert.equal((await call('get_environment', { env_id })).pending_changes.length, 2)
      const { deployments } = await call('deploy', { env_id }), res = await call('wait_for_deploy', { deployment_ids: deployments.map((d: any) => d.id) }); assert.deepEqual(res.map((x: any) => x.status), ['ACTIVE', 'ACTIVE'])
      const real = (await api(`/envs/${env_id}`)).services, pass = real.find((x: any) => x.id === pg.id).config.vars.POSTGRES_PASSWORD, clave = real.find((x: any) => x.id === fn.id).config.vars.CLAVE, l = await call('get_logs', { service_id: fn.id, type: 'runtime' })
      assert.match(l.log, /conecta a postgresql:\/\/\S*\(hidden\)@\S+ \(hidden\)/); assert.ok(clave.length > 20 && !JSON.stringify([l, await call('get_service', { service_id: pg.id })]).includes(pass) && !l.log.includes(clave))
      await c.close(); const [a] = (await api('/tokens')).filter((x: any) => x.name === 'total'); assert.ok(a.used); await api(`/tokens/${a.id}`, 'DELETE'); await assert.rejects(open(token))
    }),
    t.test('agente: permisos, herramientas y errores', async () => {
      const seen: any[] = []; let script: ((b: any) => any)[] = []
      const sse = (content: any[], stop: string) => { const ev = (type: string, o: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`; return { sse: ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }) + content.map((c, index) => ev('content_block_start', { index, content_block: c.type === 'text' ? { type: 'text', text: '' } : { ...c, input: {} } }) + ev('content_block_delta', { index, delta: c.type === 'text' ? { type: 'text_delta', text: c.text } : { type: 'input_json_delta', partial_json: JSON.stringify(c.input) } }) + ev('content_block_stop', { index })).join('') + ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }) + ev('message_stop', {}) } }
      const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input }), text = (t: string) => ({ type: 'text', text: t })
      fakes['/claude/'] = q => { if (q.headers.authorization !== `Bearer sk-ant-${'k'.repeat(30)}`) return undefined; if (q.method === 'GET') return { id: 'm', type: 'model' }; seen.push(q.body); return script.shift()!(q.body) }
      await assert.rejects(api('/agent', 'PUT', { key: `sk-ant-${'z'.repeat(30)}` })); await api('/agent', 'PUT', { key: `sk-ant-${'k'.repeat(30)}` }); assert.equal((await api('/agent')).ready, true)
      const p = await api('/projects', 'POST', { name: 'charla', create: { type: 'function', code: "Bun.serve({port:process.env.PORT,fetch:()=>new Response('x')})" } }), [s] = p.created, live = async () => (await api(`/envs/${p.env}`)).services[0].status
      const w = new WebSocket(`ws://127.0.0.1:${PANEL}/ws/agent`, { headers: { cookie: getCookie(), origin: `http://127.0.0.1:${PANEL}` } } as any); await new Promise((ok, no) => { w.onopen = ok; w.onerror = no })
      const say = (t: string, allow: boolean) => new Promise<any[]>(ok => { const log: any[] = []; w.onmessage = async e => { const m = JSON.parse(String(e.data)); log.push(m); if (m.t === 'ask') { assert.equal(await live(), 'NEW', 'desplegó sin permiso'); w.send(JSON.stringify({ answer: m.id, ok: allow })) } if (m.t === 'end') ok(log) }; w.send(JSON.stringify({ text: t, env: p.env, service: s })) })
      script = [() => sse([text('Miro.'), use('t1', 'deploy', { env_id: p.env })], 'tool_use'), () => sse([text('No lo hice.')], 'end_turn')]
      let log = await say('desplegá', false); assert.equal(log.find(m => m.t === 'ask').text, 'Desplegar function-bun en charla / production'); assert.equal(log.at(-1).error, null); assert.equal(await live(), 'NEW')
      assert.match(seen[0].messages[0].content, new RegExp(`"function-bun" \\(${s}\\)`)); const r1 = seen[1].messages.at(-1).content[0]; assert.deepEqual([r1.tool_use_id, r1.is_error, r1.content], ['t1', true, 'The user declined this action']); assert.ok(seen[0].tools.every((x: any) => x.eager_input_streaming))
      script = [() => sse([use('t2', 'deploy', { env_id: 5 }), use('t3', 'deploy', { env_id: p.env })], 'tool_use'), b => sse([use('t4', 'wait_for_deploy', { deployment_ids: JSON.parse(b.messages.at(-1).content[1].content).deployments.map((d: any) => d.id) })], 'tool_use'), () => sse([text('Listo.')], 'end_turn')]
      log = await say('ahora sí', true); assert.equal(log.at(-1).error, null); assert.equal(await live(), 'ACTIVE'); assert.match(seen[3].messages.at(-1).content[0].content, /INVALID_JSON/); assert.match(seen[4].messages.at(-1).content[0].content, /ACTIVE/)
      // El historial sólo crece y un rechazo no deja rastros.
      assert.deepEqual(seen[4].messages.slice(0, seen[0].messages.length), seen[0].messages); const n = seen[4].messages.length
      script = [() => sse([], 'refusal')]; log = await say('algo raro', true); assert.match(log.at(-1).error, /no pudo ayudar/)
      script = [() => sse([text('ok')], 'end_turn')]; await say('seguimos', true); assert.equal(seen.at(-1).messages.length, n + 2); w.close()
      const x = new WebSocket(`ws://127.0.0.1:${PANEL}/ws/agent`, { headers: { origin: `http://127.0.0.1:${PANEL}` } } as any); await new Promise((ok, no) => { x.onerror = ok; x.onopen = () => no(new Error('entró sin sesión')) })
    }),
  ])
})
