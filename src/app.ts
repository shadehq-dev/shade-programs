import { Hono, type Context } from 'hono'
import * as z from 'zod'
import { forwardCall, personalData, PersonalDataSubject, ProgramCall } from './calls.js'
import { sameText } from './constant-time.js'
import { checkDeclaration } from './declaration.js'
import type { HostConfig } from './config.js'
import { DAY_MS, type Recorder } from './oversight.js'
import { HostError } from './errors.js'
import type { ProgramManager } from './programs.js'

/*
 * The host's API (decision 0002 point 14; plan step H1), reached only by its SHADE instance:
 * - `GET /health`: whether it answers, for the container's health check; no token.
 * - `POST /v1/programs/check`: a `program.json` checked, its normalised form or each problem in a line; nothing runs.
 * - `POST /v1/programs`: an approved declaration registered, `{ declaration, trusted }` (step H3).
 * - `GET /v1/programs`, `GET /v1/programs/:name`: their status (pulling, scanning, running, restarting, failed, stopped).
 * - `POST /v1/programs/:name/start` with `{ token }`, its token on SHADE's API (step H6), and `/stop`: a start answers
 *   at once (202); follow it with the status. The token is kept, never answered or logged.
 * - `GET /v1/programs/:name/logs?lines=N&since=…`: the lines it wrote, kept for SHADE_PROGRAMS_KEEP_DAYS (step H4).
 * - `GET /v1/programs/:name/metrics?since=…`: its `docker stats` samples, kept as long (step H4).
 * - `DELETE /v1/programs/:name`: a revoked program taken off the host (step H5).
 * - `POST /v1/programs/:name/call`: SHADE's sanctioned call to a running program's port (step H5, calls.ts).
 * - `POST /v1/programs/:name/personal-data/find`, `/erase`: what it keeps about one person (step H5, decision 0018).
 * Every `/v1` route needs the shared token.
 */

/** The most log lines one answer gives. */
const MAX_LOG_LINES = 5000
/** The most samples one answer gives: three days at one every half minute. */
const MAX_SAMPLES = 8640

/** A `since` query as an ISO time, `fallback` when there is none; undefined when it is not a time. */
function sinceOf(value: string | undefined, fallback: string | undefined): string | undefined | false {
  if (value === undefined) return fallback
  const time = Date.parse(value)
  return Number.isNaN(time) ? false : new Date(time).toISOString()
}

/** The two operations of the personal data convention; the route's pattern lets nothing else through. */
const Operation = z.enum(['find', 'erase'])

const Registration = z.strictObject({ declaration: z.unknown(), trusted: z.boolean().default(false) })

/** A start: the program's token on SHADE's API, fresh from SHADE (step H6), given to the container as SHADE_TOKEN. */
const Start = z.strictObject({ token: z.string().min(20).max(512).regex(/^[!-~]+$/, 'A token is printable characters without spaces') })

const STATUS = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 422, BAD_GATEWAY: 502, TIMEOUT: 504 } as const

/** A refusal as the API answers it. */
function refused(c: Context, error: unknown) {
  if (error instanceof HostError) return c.json({ error: { code: error.code, message: error.message } }, STATUS[error.code])
  throw error
}

/** What a check refused, in a line per problem. */
const problemsOf = (error: z.ZodError) => error.issues.map(issue => `${issue.path.join('.') || 'the request'}: ${issue.message}`)

export function createApp(config: Pick<HostConfig, 'SHADE_PROGRAMS_TOKEN'>, programs: ProgramManager, recorder: Recorder, options: { fetchImpl?: typeof fetch } = {}): Hono {
  const app = new Hono()

  app.get('/health', c => c.json({ ok: true }))

  app.use('/v1/*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const given = header.startsWith('Bearer ') ? header.slice(7) : ''
    if (!given || !sameText(given, config.SHADE_PROGRAMS_TOKEN)) return c.json({ error: { code: 'UNAUTHORIZED', message: 'Unauthorized' } }, 401)
    await next()
    return undefined
  })

  app.post('/v1/programs/check', async (c) => {
    const body = await c.req.json().catch(() => undefined)
    if (body === undefined) return c.json({ error: { code: 'VALIDATION', message: 'Send the declaration as JSON' } }, 422)
    const checked = checkDeclaration(body)
    return checked.ok
      ? c.json({ declaration: checked.declaration })
      : c.json({ error: { code: 'VALIDATION', message: 'This is not a valid program declaration', problems: checked.problems } }, 422)
  })

  app.post('/v1/programs', async (c) => {
    const body = Registration.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) return c.json({ error: { code: 'VALIDATION', message: 'Send { declaration, trusted } as JSON' } }, 422)
    const checked = checkDeclaration(body.data.declaration)
    if (!checked.ok) return c.json({ error: { code: 'VALIDATION', message: 'This is not a valid program declaration', problems: checked.problems } }, 422)
    try {
      return c.json({ program: await programs.register(checked.declaration, body.data.trusted) }, 201)
    } catch (error) {
      return refused(c, error)
    }
  })

  app.get('/v1/programs', c => c.json({ programs: programs.list() }))

  app.get('/v1/programs/:name', (c) => {
    try {
      return c.json({ program: programs.view(c.req.param('name')) })
    } catch (error) {
      return refused(c, error)
    }
  })

  app.post('/v1/programs/:name/start', async (c) => {
    const body = Start.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) return c.json({ error: { code: 'VALIDATION', message: 'Send { token }: the token of the program on the API of SHADE', problems: problemsOf(body.error) } }, 422)
    try {
      return c.json({ program: await programs.start(c.req.param('name'), body.data.token) }, 202)
    } catch (error) {
      return refused(c, error)
    }
  })

  app.post('/v1/programs/:name/stop', async (c) => {
    try {
      return c.json({ program: await programs.stop(c.req.param('name')) })
    } catch (error) {
      return refused(c, error)
    }
  })

  app.delete('/v1/programs/:name', async (c) => {
    try {
      await programs.remove(c.req.param('name'))
      return c.body(null, 204)
    } catch (error) {
      return refused(c, error)
    }
  })

  app.post('/v1/programs/:name/call', async (c) => {
    const call = ProgramCall.safeParse(await c.req.json().catch(() => undefined))
    if (!call.success) return c.json({ error: { code: 'VALIDATION', message: 'This is not a call: { method, path, port?, headers?, body?, timeoutMs? }', problems: problemsOf(call.error) } }, 422)
    try {
      return c.json(await forwardCall(programs, c.req.param('name'), call.data, options))
    } catch (error) {
      return refused(c, error)
    }
  })

  app.post('/v1/programs/:name/personal-data/:operation{find|erase}', async (c) => {
    const subject = PersonalDataSubject.safeParse(await c.req.json().catch(() => undefined))
    if (!subject.success) return c.json({ error: { code: 'VALIDATION', message: 'Name the person: { email } or { userIds }', problems: problemsOf(subject.error) } }, 422)
    try {
      return c.json(await personalData(programs, c.req.param('name'), Operation.parse(c.req.param('operation')), subject.data, options))
    } catch (error) {
      return refused(c, error)
    }
  })

  app.get('/v1/programs/:name/logs', async (c) => {
    const lines = Math.min(Math.max(Number.parseInt(c.req.query('lines') ?? '200', 10) || 200, 1), MAX_LOG_LINES)
    const since = sinceOf(c.req.query('since'), undefined)
    if (since === false) return c.json({ error: { code: 'VALIDATION', message: 'since must be a time, such as 2026-11-04T10:00:00Z' } }, 422)
    try {
      const name = c.req.param('name')
      programs.view(name)
      return c.json({ lines: await recorder.logs(name, { lines, ...(since ? { since } : {}) }) })
    } catch (error) {
      return refused(c, error)
    }
  })

  app.get('/v1/programs/:name/metrics', async (c) => {
    const since = sinceOf(c.req.query('since'), new Date(Date.now() - DAY_MS).toISOString())
    if (since === false || since === undefined) return c.json({ error: { code: 'VALIDATION', message: 'since must be a time, such as 2026-11-04T10:00:00Z' } }, 422)
    try {
      const name = c.req.param('name')
      programs.view(name)
      return c.json({ samples: await recorder.metrics(name, { since, limit: MAX_SAMPLES }) })
    } catch (error) {
      return refused(c, error)
    }
  })

  app.notFound(c => c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404))
  return app
}
