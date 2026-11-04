import * as z from 'zod'

/*
 * The host's settings, from the environment: the only place that reads it. The host serves one SHADE instance
 * (decision 0024 point 2), which calls it with the token both share.
 */
const Env = z.object({
  /** The token the host's SHADE instance sends (`Authorization: Bearer …`): at least 32 characters. */
  SHADE_HOST_TOKEN: z.string().min(32, 'SHADE_HOST_TOKEN must be at least 32 characters'),
  /** Where the host listens. */
  SHADE_HOST_PORT: z.coerce.number().int().min(1).max(65_535).default(8090),
  /**
   * The SHADE instance this host serves, as its services reach it (on Coolify usually an internal http address): each
   * service gets it as SHADE_API_URL, and the egress proxy lets them reach this one origin, private or plain http.
   */
  SHADE_API_URL: z.url({ protocol: /^https?$/, error: 'SHADE_API_URL must be the http or https address of the API of the SHADE instance, as the services reach it' }),
  /** The folder where the host keeps its state (and, from step H4, logs and metrics). */
  SHADE_HOST_DATA: z.string().min(1).default('./data'),
  /** `on`: untrusted services run under gVisor (`runsc`) and never start without it. `off`: for development only. */
  SHADE_HOST_GVISOR: z.enum(['on', 'off']).default('on'),
  /** `auto`: a disk limit on the container's layer where Docker's storage driver allows one. */
  SHADE_HOST_STORAGE_LIMIT: z.enum(['auto', 'on', 'off']).default('auto'),
  /** Restarts in a row before a service is marked failed. */
  SHADE_HOST_MAX_RESTARTS: z.coerce.number().int().min(0).max(1000).default(10),
  /** How many days of each service's logs and metrics are kept. */
  SHADE_HOST_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Where the egress proxy listens, on every network the host is on. */
  SHADE_HOST_EGRESS_PORT: z.coerce.number().int().min(1).max(65_535).default(3128),
  /** The host's own container (its name or id), joined to each service's network so the service reaches the egress. */
  SHADE_HOST_CONTAINER: z.string().min(1).optional(),
  /** The `docker` command the host runs. */
  SHADE_HOST_DOCKER: z.string().min(1).default('docker')
})
export type HostConfig = z.infer<typeof Env>

/** The settings, or an error that names what is wrong. */
export function loadConfig(env: Record<string, string | undefined> = process.env): HostConfig {
  const parsed = Env.safeParse(env)
  if (!parsed.success) throw new Error(`shade-host cannot start: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  return parsed.data
}
