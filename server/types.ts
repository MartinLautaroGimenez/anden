export type Source =
  | { type: 'repo'; repo: string; branch: string }
  | { type: 'image'; image: string }
  | { type: 'function'; code: string }
  | { type: 'upload' }

export interface Config {
  source: Source
  vars: Record<string, string>
  /** Puerto donde escucha la app; null = se detecta. */
  port: number | null
  domains: string[]
  /** Puerto del contenedor que se publica por TCP y puerto asignado en el servidor. */
  tcp: { port: number; hostPort: number } | null
  volumes: { name: string; mount: string }[]
  /** Argumentos para el entrypoint de la imagen (templates). */
  args: string[]
  start: string
  build: string
  preDeploy: string
  rootDir: string
  builder: 'auto' | 'dockerfile' | 'railpack' | 'static'
  outputDir: string
  watch: string[]
  replicas: number
  cpu: number
  memMb: number
  cron: string
  healthPath: string
  healthTimeout: number
  restart: 'on-failure' | 'always' | 'no'
  autoDeploy: boolean
  waitCi: boolean
  /** Archivos de configuración que se copian al contenedor. */
  files: { path: string; content: string }[]
  /** Minutos sin visitas antes de detenerse; 0 = nunca. */
  sleep: number
}
export type Status = 'QUEUED' | 'BUILDING' | 'DEPLOYING' | 'ACTIVE' | 'SLEEPING' | 'COMPLETED' | 'FAILED' | 'CRASHED' | 'REMOVED' | 'SKIPPED'
export type Kind = 'repo' | 'image' | 'database' | 'function' | 'bucket' | 'sandbox'
export interface Project { id: string; name: string; created: number; previews: { on: boolean; skip: string[] } }
export interface Env { n: number; id: string; project_id: string; name: string; shared: Record<string, string>; pr: { repo: string; number: number } | null }
export interface Service { id: string; env_id: string; grp: string | null; name: string; kind: Kind; icon: string; x: number; y: number; config: Config; deployed: Config | null; token: string; created: number }
export interface Deployment { id: string; service_id: string; status: Status; message: string; via: string; sha: string | null; author: string | null; image: string | null; containers: string[]; port: number | null; /** La del panel más lo que dice el archivo del repositorio. */ config: Config; base: Config; repoFile: RepoFile | null; error: string | null; created: number; finished: number | null }
/** Lo que definió railway.json o railway.toml en el último deploy. */
export interface RepoFile { name: string; /** Valores ya validados; se aplican sobre la configuración del panel. */ patch: Partial<Config>; set: Record<string, string>; ignored: string[] }
export interface Change { service: string; name: string; field: string; type: 'new' | 'edit' }
/** Lo que recibe el panel por cada servicio. */
export interface ServiceView extends Omit<Service, 'deployed' | 'token'> {
  status: Status | 'NEW'
  live: boolean
  isNew: boolean
  slug: string
  provided: Record<string, string>
  latest: { id: string; status: Status; error: string | null } | null
  repoFile: RepoFile | null
}
export interface EnvView { env: { id: string; name: string; shared: Record<string, string> }; services: ServiceView[]; edges: { from: string; to: string }[]; changes: Change[] }
export interface TemplateView { id: string; name: string; description: string; icon: string; category: string; services: number }
export interface MetricPoint { ts: number; cpu: number | null; mem: number | null; rx: number | null; tx: number | null; disk: number | null }
