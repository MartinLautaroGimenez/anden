import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'anden-test-'))
const { planIngress, parseTunnel } = await import('../server/cloudflare.ts'), { procAddr, requestCounts } = await import('../server/sleep.ts'), { redact, TOOLS } = await import('../server/tools.ts')

test('las rutas del túnel conservan lo ajeno', () => {
  const S = 'http://edge:80', own = { hostname: 'casa.x.com', service: 'http://10.0.0.5' }, end = { service: 'http_status:404' }
  assert.deepEqual(planIngress([], ['a.x.com'], [], S), { rules: [{ hostname: 'a.x.com', service: S }, end], hosts: ['a.x.com'] })
  assert.deepEqual(planIngress([{ hostname: 'a.x.com', service: S }, own, end], [], ['a.x.com'], S), { rules: [own, end], hosts: [] })
  // Una ruta manual al mismo destino, o un comodín que ya la cubre, no se duplica ni se adopta.
  assert.deepEqual(planIngress([{ hostname: '*.x.com', service: S }, end], ['a.x.com'], [], S), { rules: [{ hostname: '*.x.com', service: S }, end], hosts: [] })
  assert.deepEqual(planIngress([{ hostname: 'm.x.com', service: S }, end], [], [], S).rules.length, 2)
  assert.deepEqual(planIngress([{ service: S }], ['a.x.com'], [], S), { rules: [{ service: S }], hosts: [] })
  assert.equal(parseTunnel('cualquier cosa'), null); assert.equal(parseTunnel(undefined), null)
})
test('actividad del proxy', () => {
  assert.equal(procAddr('10.237.1.3', 3000), '0301ED0A:0BB8')
  assert.deepEqual([...requestCounts('traefik_service_requests_total{code="200",method="GET",protocol="http",service="ab1@file"} 3\ntraefik_service_requests_total{code="500",method="GET",protocol="http",service="ab1@file"} 1.2e+01\n')], [['ab1', 15]])
})
test('los logs no muestran secretos y ninguna herramienta borra', () => {
  assert.equal(redact('postgres://u:abc123@h/db clave p@ss/word1 p%40ss%2Fword1', ['p@ss/word1', 'abc']), 'postgres://u:(hidden)@h/db clave (hidden) (hidden)')
  assert.ok(!TOOLS.some(t => /delete|remove|destroy/.test(t.name))); for (const t of TOOLS.filter(t => ['deploy', 'restart', 'rollback'].includes(t.name))) assert.ok(t.confirm && t.write)
})
