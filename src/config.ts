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
  /** The SHADE instance this host serves, for the services' tokens and calls (later steps). */
  SHADE_API_URL: z.url().optional()
})
export type HostConfig = z.infer<typeof Env>

/** The settings, or an error that names what is wrong. */
export function loadConfig(env: Record<string, string | undefined> = process.env): HostConfig {
  const parsed = Env.safeParse(env)
  if (!parsed.success) throw new Error(`shade-host cannot start: ${parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  return parsed.data
}
