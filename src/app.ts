import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { checkDeclaration } from './declaration.js'
import type { HostConfig } from './config.js'

/*
 * The host's API (decision 0024; plan step H1), reached only by its SHADE instance:
 * - `GET /health`: whether it answers, for the container's health check; no token.
 * - `POST /v1/services/check`: a `service.json` checked, its normalised form or each problem in a line; nothing runs.
 * Every `/v1` route needs the shared token. Running services comes in step H3.
 */

/** Whether `given` is the token, in constant time. */
function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function createApp(config: Pick<HostConfig, 'SHADE_HOST_TOKEN'>): Hono {
  const app = new Hono()

  app.get('/health', c => c.json({ ok: true }))

  app.use('/v1/*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!given || !sameToken(given, config.SHADE_HOST_TOKEN)) return c.json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }, 401)
    await next()
    return undefined
  })

  app.post('/v1/services/check', async (c) => {
    const body = await c.req.json().catch(() => undefined)
    if (body === undefined) return c.json({ error: { code: 'VALIDATION', message: 'Send the declaration as JSON' } }, 422)
    const checked = checkDeclaration(body)
    return checked.ok
      ? c.json({ declaration: checked.declaration })
      : c.json({ error: { code: 'VALIDATION', message: 'This is not a valid service declaration', problems: checked.problems } }, 422)
  })

  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))
  return app
}
