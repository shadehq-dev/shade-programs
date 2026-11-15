import * as z from 'zod'

/*
 * The host's settings, from the environment: the only place that reads it. The host serves one SHADE instance
 * (decision 0002 point 14.2), which calls it with the token both share.
 */
const Env = z.object({
  /** The token the host's SHADE instance sends (`Authorization: Bearer …`): at least 32 characters. */
  SHADE_PROGRAMS_TOKEN: z.string().min(32, 'SHADE_PROGRAMS_TOKEN must be at least 32 characters'),
  /** Where the host listens. */
  SHADE_PROGRAMS_PORT: z.coerce.number().int().min(1).max(65_535).default(8090),
  /**
   * The SHADE instance this host serves, as its programs reach it (on Coolify usually an internal http address): each
   * program gets it as SHADE_API_URL, and the egress proxy lets them reach this one origin, private or plain http.
   */
  SHADE_API_URL: z.url({ protocol: /^https?$/, error: 'SHADE_API_URL must be the http or https address of the API of the SHADE instance, as the programs reach it' }),
  /** The folder where the host keeps its state (and, from step H4, logs and metrics). */
  SHADE_PROGRAMS_DATA: z.string().min(1).default('./data'),
  /** `on`: untrusted programs run under gVisor (`runsc`) and never start without it. `off`: for development only. */
  SHADE_PROGRAMS_GVISOR: z.enum(['on', 'off']).default('on'),
  /** `auto`: a disk limit on the container's layer where Docker's storage driver allows one. */
  SHADE_PROGRAMS_STORAGE_LIMIT: z.enum(['auto', 'on', 'off']).default('auto'),
  /** Restarts in a row before a program is marked failed. */
  SHADE_PROGRAMS_MAX_RESTARTS: z.coerce.number().int().min(0).max(1000).default(10),
  /** How many days of each program's logs and metrics are kept. */
  SHADE_PROGRAMS_KEEP_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  /** Where the egress proxy listens, on every network the host is on. */
  SHADE_PROGRAMS_EGRESS_PORT: z.coerce.number().int().min(1).max(65_535).default(3128),
  /** The host's own container (its name or id), joined to each program's network so the program reaches the egress. */
  SHADE_PROGRAMS_CONTAINER: z.string().min(1).optional(),
  /** The `docker` command the host runs. */
  SHADE_PROGRAMS_DOCKER: z.string().min(1).default('docker')
})
export type HostConfig = z.infer<typeof Env>

/** The settings, or an error that names what is wrong. */
export function loadConfig(env: Record<string, string | undefined> = process.env): HostConfig {
  const parsed = Env.safeParse(env)
  if (!parsed.success) throw new Error(`shade-services cannot start: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  return parsed.data
}
