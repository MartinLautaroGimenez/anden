import path from 'node:path'

const env = process.env
export const ROOT = path.resolve(import.meta.dirname, '..')
export const DATA = path.resolve(env.DATA_DIR ?? path.join(ROOT, 'data'))
export const PORT = Number(env.PANEL_PORT ?? 4000)
export const HOST = env.PANEL_HOST ?? '127.0.0.1'
/** Los dominios generados son <servicio>-<entorno>.<BASE_DOMAIN>. */
export const BASE_DOMAIN = env.BASE_DOMAIN ?? 'localhost'
export const HTTP_PORT = Number(env.HTTP_PORT ?? 80)
export const HTTPS_PORT = Number(env.HTTPS_PORT ?? 443)
/** "off": el TLS lo termina Cloudflare. "auto": Traefik pide certificados a Let's Encrypt. */
export const TLS = env.TLS === 'auto' ? 'auto' : 'off'
export const ACME_EMAIL = env.ACME_EMAIL ?? ''
/** Host que se muestra para los TCP proxy. */
export const TCP_HOST = env.TCP_HOST ?? 'localhost'
export const TCP_PORTS: [number, number] = [20000, 20999]
/** Prefijo de contenedores, redes y volúmenes; permite convivir a dos instalaciones. */
export const PREFIX = env.ANDEN_PREFIX ?? 'anden'
/** Primer octeto doble de las redes privadas: 10.<SUBNET_BASE>.<n>.0/24 */
export const SUBNET_BASE = Number(env.SUBNET_BASE ?? 201)
export const GIT_PROTOCOLS = env.GIT_ALLOW_PROTOCOL ?? 'https'
export const POLL_SECONDS = Number(env.POLL_SECONDS ?? 60)
export const PRIVATE_SUFFIX = 'anden.internal'
export const PUBLIC_SCHEME = env.PUBLIC_SCHEME ?? (BASE_DOMAIN === 'localhost' ? 'http' : 'https')
export const FUNCTION_IMAGE = env.FUNCTION_IMAGE ?? 'oven/bun:1-alpine'
/** El plan y el frontend de BuildKit tienen que ser de la misma versión que el binario instalado. */
export const RAILPACK_VERSION = env.RAILPACK_VERSION ?? '0.46.2'
export const PUBLIC_PORT = PUBLIC_SCHEME === 'http' && HTTP_PORT !== 80 ? `:${HTTP_PORT}` : ''
