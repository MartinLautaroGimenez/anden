import nodemailer from 'nodemailer'
import { setting } from './db.ts'

export interface Alerts { telegramToken: string; telegramChat: string; discord: string; smtpHost: string; smtpPort: number; smtpUser: string; smtpPass: string; email: string }
export const alertConfig = (): Alerts => ({ telegramToken: '', telegramChat: '', discord: '', smtpHost: '', smtpPort: 587, smtpUser: '', smtpPass: '', email: '', ...JSON.parse(setting('alerts') ?? '{}') })

async function post(name: string, url: string, body: unknown) {
  // El mensaje de error nunca incluye la URL: contiene el token.
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) }).catch(() => { throw new Error(`${name} could not be reached`) })
  if (!r.ok) throw new Error(`${name}: ${((await r.json().catch(() => ({}))) as any).description ?? `error ${r.status}`}`)
}
export async function send(title: string, text: string): Promise<{ sent: string[]; errors: string[] }> {
  const c = alertConfig(), jobs: [string, Promise<unknown>][] = [], msg = `${title}\n${text}`.slice(0, 1800)
  if (c.telegramToken && c.telegramChat) jobs.push(['Telegram', post('Telegram', `${process.env.TELEGRAM_API ?? 'https://api.telegram.org'}/bot${c.telegramToken}/sendMessage`, { chat_id: c.telegramChat, text: msg })])
  if (c.discord) jobs.push(['Discord', post('Discord', c.discord, { content: msg, allowed_mentions: { parse: [] } })])
  if (c.smtpHost && c.email) jobs.push(['Email', nodemailer.createTransport({ host: c.smtpHost, port: c.smtpPort, secure: c.smtpPort === 465, requireTLS: c.smtpPort === 587, connectionTimeout: 15_000, auth: c.smtpUser ? { user: c.smtpUser, pass: c.smtpPass } : undefined }).sendMail({ from: c.smtpUser.includes('@') ? c.smtpUser : c.email, to: c.email, subject: `[Andén] ${title}`, text })])
  const r = await Promise.allSettled(jobs.map(j => j[1]))
  return { sent: jobs.filter((_, i) => r[i].status === 'fulfilled').map(j => j[0]), errors: r.flatMap((x, i) => x.status === 'rejected' ? [`${jobs[i][0]}: ${x.reason?.message ?? 'failed'}`] : []) }
}
/** Nunca frena ni rompe la operación que avisa. */
export const notify = (title: string, text: string) => { void send(title, text).then(r => r.errors.forEach(e => console.warn('alert', e)), e => console.warn('alert', e.message)) }
