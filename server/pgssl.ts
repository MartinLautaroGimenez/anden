/** SSL para Postgres con un certificado propio: cifra la conexión, pero no acredita la identidad del servidor (sirve para sslmode=require, no para verify-full). */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const F = '/etc/anden-ssl.pem'
/** La clave tiene que ser del usuario postgres, cuyo número cambia según la imagen. */
export const PG_SSL_ENTRY = ['/bin/sh', '-c', `chown postgres ${F} && exec docker-entrypoint.sh "$@" -c ssl=on -c ssl_cert_file=${F} -c ssl_key_file=${F}`, 'postgres']
/** Clave y certificado juntos en PEM. */
export async function selfSigned(host: string): Promise<string> {
  const { stdout } = await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256', '-days', '7300', '-subj', '/CN=anden-postgres', '-addext', `subjectAltName=DNS:${host}`, '-keyout', '-', '-out', '-'])
  return stdout
}
