# Andén

Tu propia plataforma de deploy, para un servidor. Lienzo visual, repos de GitHub, bases de datos, templates, funciones, buckets S3, dominios, métricas, logs y consola.

## Instalar

En una VM con Docker (recomendado: 4 vCPU, 8 GB de RAM, 60 GB de disco):

1. `cp .env.example .env` y completá los valores.
2. `docker compose up -d --build` (con Cloudflare: `docker compose --profile tunnel up -d --build`).
3. `docker compose logs panel` muestra el código de configuración inicial para crear tu cuenta.

### Cloudflare Tunnel

En el túnel agregá dos *public hostnames*, ambos hacia `http://anden-edge:80`: `anden.tudominio.com` y `*.tudominio.com`. El comodín necesita además un registro DNS `*` CNAME a `<id-del-tunel>.cfargotunnel.com` con proxy activado. El certificado gratuito cubre un solo nivel (`x.tudominio.com`, no `x.apps.tudominio.com`). Los registros que ya existan tienen prioridad sobre el comodín.

Para usar otros dominios sin tocar Cloudflare a mano, conectalo en *Ajustes del servidor → Dominios de Cloudflare*. Al desplegar, Andén crea el registro DNS y la ruta del túnel de cada dominio, y los quita cuando sacás el dominio. Nunca modifica registros que no haya creado. Funciona con túneles administrados desde el panel de Cloudflare, o sin túnel indicando la dirección pública del servidor.

## Seguridad

El panel controla Docker: quien entra es administrador del servidor. Usá una VM dedicada, una contraseña fuerte y, si lo publicás, poné Cloudflare Access delante (dejando libre `/webhooks/github`, `/api/upload/*` y, si lo usás desde afuera, `/mcp`). Está pensado para código propio: los contenedores no son un aislamiento suficiente para código de desconocidos.

Activá la verificación en dos pasos en *Ajustes del servidor → Seguridad*.

## Backups

Las bases de datos y los volúmenes se copian una vez por día. En *Ajustes del servidor → Backups* se elige la hora, cuántos conservar y un destino externo compatible con S3 (Cloudflare R2, Backblaze B2, AWS). Sin destino externo, las copias quedan sólo en el servidor. Cada servicio tiene una pestaña *Backups* para copiar, descargar y restaurar; antes de restaurar se guarda el estado actual.

La configuración del panel también se copia, cifrada. Guardá el código de recuperación fuera del servidor. Para abrirla sin Andén:

`openssl enc -d -aes-256-cbc -pbkdf2 -in anden-panel.tar.gz.enc -pass pass:CODIGO | tar -xz`

Los archivos resultantes (`anden.db` y `secret.key`) van en el volumen `anden_data`, con el panel detenido.

## Actualizaciones

Instalá con `git clone`: Andén avisa cuando hay una versión nueva y se actualiza desde *Ajustes del servidor → Actualizaciones*, a mano o automáticamente. Las apps siguen funcionando durante el proceso. Si la versión nueva no compila o no arranca, vuelve la anterior. A mano: `git pull && docker compose up -d --build`. Con actualización automática, quien pueda escribir en la rama del repositorio controla el servidor.

## GitHub y previews

*Ajustes del servidor → GitHub → Conectar GitHub* crea una GitHub App privada en tu cuenta. Cada push a la rama conectada se despliega solo. En *Ajustes del proyecto* podés activar un entorno temporal por cada pull request, con URL propia y bases vacías; los pull requests de forks se ignoran porque podrían leer tus variables.

## Mudarse desde Railway

Cada servicio recibe también las variables de Railway equivalentes (`RAILWAY_VOLUME_MOUNT_PATH`, `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_PUBLIC_DOMAIN`…), así una app hecha para Railway encuentra su volumen sin cambios.

*Nuevo → Importar desde Railway* copia servicios, variables, referencias y, si querés, los datos de Postgres. Sólo lee de Railway. Los servicios quedan listos sin arrancar, para que nada corra dos veces. No se copian: archivos de volúmenes, buckets, funciones ni datos de MySQL, Redis y MongoDB; el informe final indica qué revisar.

## railway.json

Si el repositorio trae `railway.json` o `railway.toml`, Andén lo lee en cada deploy desde la carpeta del servicio o desde la raíz. Como en Railway, sus valores mandan sobre los del panel, incluidos los de `environments`. *Ajustes* muestra cuáles se aplicaron. Los planes de Nixpacks y las regiones se ignoran.

## Claude

*Ajustes del servidor → Claude* pide una clave de la API de Anthropic y activa el asistente: crea servicios a partir de una descripción, lee logs y explica por qué falló un deploy. Pide permiso antes de desplegar, reiniciar o volver atrás, y no puede borrar nada. A Anthropic se envían tus mensajes, la configuración y los logs que lee; los valores de las variables no, y las claves que aparezcan en los logs se tapan cuando se reconocen. El modelo se cambia con `AGENT_MODEL`.

## MCP

*Ajustes del servidor → Servidor MCP* crea tokens para administrar Andén desde Claude Code u otro cliente. Un token puede ser de sólo lectura o permitir cambios; con cambios, quien pide confirmación antes de desplegar es el cliente que uses, no Andén.

## Dormir sin visitas

*Ajustes → Deploy → Dormir sin visitas* detiene un servicio sin tráfico y lo arranca con la siguiente visita, que espera unos segundos. Cuentan las visitas y conexiones que llegan por su dominio: las llamadas por la red privada no lo despiertan ni evitan que se duerma. No es para bots, workers ni procesos que trabajan solos.

## Postgres y SSL

Las bases Postgres aceptan conexiones con y sin SSL. El certificado lo genera Andén en cada deploy, así que cifra pero no acredita al servidor: usá `sslmode=require` o `rejectUnauthorized: false`, no `verify-full`. Una base creada antes de esta función lo activa al volver a desplegarla.

En *Resumen* se ven las conexiones, el tamaño y las consultas más lentas (con la extensión `pg_stat_statements`). En *Ajustes* se instalan extensiones, se regenera la contraseña —lo que vuelve a desplegar los servicios que la usan— y se crea un usuario de sólo lectura.

## Templates

Cada archivo de `templates/` es un template. `${{secret(32)}}` genera una clave, `${{Servicio.VARIABLE}}` conecta servicios y `use:` incluye otro template, `files:` agrega archivos de configuración y `tcp:` publica un puerto.

## Desarrollo

`npm install`, `npm run build`, `npm start`. Pruebas: `npm test` y `npm run test:e2e` (usa Docker de verdad).
