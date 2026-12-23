# Andén

Tu propia plataforma de deploy, para un servidor. Lienzo visual, repos de GitHub, bases de datos, templates, funciones, buckets S3, dominios, métricas, logs y consola.

## Instalar

En una VM con Docker (recomendado: 4 vCPU, 8 GB de RAM, 60 GB de disco):

1. `cp .env.example .env` y completá los valores.
2. `docker compose up -d --build` (con Cloudflare: `docker compose --profile tunnel up -d --build`).
3. `docker compose logs panel` muestra el código de configuración inicial para crear tu cuenta.

### Cloudflare Tunnel

En el túnel agregá dos *public hostnames*, ambos hacia `http://anden-edge:80`: `anden.tudominio.com` y `*.tudominio.com`. El comodín necesita además un registro DNS `*` CNAME a `<id-del-tunel>.cfargotunnel.com` con proxy activado. El certificado gratuito cubre un solo nivel (`x.tudominio.com`, no `x.apps.tudominio.com`). Los registros que ya existan tienen prioridad sobre el comodín.

## Seguridad

El panel controla Docker: quien entra es administrador del servidor. Usá una VM dedicada, una contraseña fuerte y, si lo publicás, poné Cloudflare Access delante (dejando libre `/webhooks/github` y `/api/upload/*`). Está pensado para código propio: los contenedores no son un aislamiento suficiente para código de desconocidos.

Hacé backup del volumen `anden_data` (incluye la clave de cifrado) y de los volúmenes `anden-vol-*`.

## Templates

Cada archivo de `templates/` es un template. `${{secret(32)}}` genera una clave, `${{Servicio.VARIABLE}}` conecta servicios y `use:` incluye otro template.

## Desarrollo

`npm install`, `npm run build`, `npm start`. Pruebas: `npm test` y `npm run test:e2e` (usa Docker de verdad).
