import crypto from 'node:crypto'
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function newSecret(): string { return Array.from(crypto.randomBytes(32), b => ABC[b & 31]).join('') }
export function code(secret: string, step: number): string {
  let bits = ''; for (const c of secret) bits += ABC.indexOf(c).toString(2).padStart(5, '0')
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(b => parseInt(b, 2))), msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step))
  const h = crypto.createHmac('sha1', key).update(msg).digest(), o = h[19] & 15
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0')
}
/** Devuelve el paso usado, para no aceptar dos veces el mismo código. */
export function verify(secret: string, input: string, last = 0, now = Date.now()): number | null {
  const s = Math.floor(now / 30_000), v = input.replace(/\s/g, '')
  if (!/^\d{6}$/.test(v)) return null
  for (const n of [s, s - 1, s + 1]) if (n > last && crypto.timingSafeEqual(Buffer.from(code(secret, n)), Buffer.from(v))) return n
  return null
}
