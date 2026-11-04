import { timingSafeEqual } from 'node:crypto'
import { Hono, type Context } from 'hono'
import * as z from 'zod'
import { checkDeclaration } from './declaration.js'
import type { HostConfig } from './config.js'
import { HostError, type ServiceManager } from './services.js'

/*
 * The host's API (decision 0024; plan step H1), reached only by its SHADE instance:
 * - `GET /health`: whether it answers, for the container's health check; no token.
 * - `POST /v1/services/check`: a `service.json` checked, its normalised form or each problem in a line; nothing runs.
 * - `POST /v1/services`: an approved declaration registered, `{ declaration, trusted }` (step H3).
 * - `GET /v1/services`, `GET /v1/services/:name`: their status (pulling, scanning, running, restarting, failed, stopped).
 * - `POST /v1/services/:name/start`, `/stop`: a start answers at once (202); follow it with the status.
 * - `GET /v1/services/:name/logs?lines=N`: the last lines it wrote.
 * Every `/v1` route needs the shared token.
 */

/** The most log lines one answer gives. */
const MAX_LOG_LINES = 5000

const Registration = z.strictObject({ declaration: z.unknown(), trusted: z.boolean().default(false) })

const STATUS = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 422 } as const

/** A refusal as the API answers it. */
function refused(c: Context, error: unknown) {
  if (error instanceof HostError) return c.json({ error: { code: error.code, message: error.message } }, STATUS[error.code])
  throw error
}

/** Whether `given` is the token, in constant time. */
function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function createApp(config: Pick<HostConfig, 'SHADE_HOST_TOKEN'>, services?: ServiceManager): Hono {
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

  if (services) {
    app.post('/v1/services', async (c) => {
      const body = Registration.safeParse(await c.req.json().catch(() => undefined))
      if (!body.success) return c.json({ error: { code: 'VALIDATION', message: 'Send { declaration, trusted } as JSON' } }, 422)
      const checked = checkDeclaration(body.data.declaration)
      if (!checked.ok) return c.json({ error: { code: 'VALIDATION', message: 'This is not a valid service declaration', problems: checked.problems } }, 422)
      try {
        return c.json({ service: await services.register(checked.declaration, body.data.trusted) }, 201)
      } catch (error) {
        return refused(c, error)
      }
    })

    app.get('/v1/services', c => c.json({ services: services.list() }))

    app.get('/v1/services/:name', (c) => {
      try {
        return c.json({ service: services.view(c.req.param('name')) })
      } catch (error) {
        return refused(c, error)
      }
    })

    app.post('/v1/services/:name/start', async (c) => {
      try {
        return c.json({ service: await services.start(c.req.param('name')) }, 202)
      } catch (error) {
        return refused(c, error)
      }
    })

    app.post('/v1/services/:name/stop', async (c) => {
      try {
        return c.json({ service: await services.stop(c.req.param('name')) })
      } catch (error) {
        return refused(c, error)
      }
    })

    app.get('/v1/services/:name/logs', async (c) => {
      const lines = Math.min(Math.max(Number.parseInt(c.req.query('lines') ?? '200', 10) || 200, 1), MAX_LOG_LINES)
      try {
        return c.json({ lines: await services.logs(c.req.param('name'), lines) })
      } catch (error) {
        return refused(c, error)
      }
    })
  }

  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))
  return app
}
