import * as z from 'zod'
import type { ServiceDeclaration } from './declaration.js'
import { HostError } from './services.js'

/*
 * SHADE calling a service (decision 0024 points 5 and 8; plan step H5): the one sanctioned way in. SHADE never calls a
 * service by a plain address (its `pluginFetch` refuses private ones); it asks the host, which forwards the call:
 * - only to a running service, on a port its declaration lists, at the address its container has on its own network
 *   (`ServiceManager.address`): never anywhere else;
 * - only a path on that service (`/…`), never a scheme, a host or a path under `/.well-known/shade/`, which is the
 *   host's own (personal data, below);
 * - the request's headers from a short list, at most 1 MB of body, 10 seconds by default and 60 at most; redirects are
 *   returned as they are, never followed; at most 5 MB of answer, with its headers from a short list;
 * - each call goes in the service's log with its method, its path without the query, the status and the time taken.
 *
 * Personal data (decision 0018): a service that declares `personalData` answers two fixed paths, called only by the
 * host on SHADE's behalf, with `{ email }` when it keeps data about people by address (`kept: 'person'`) or
 * `{ userIds }` when it keeps it by SHADE's user account ids (`kept: 'user'`):
 * - `POST /.well-known/shade/personal-data/find` answers `{ records: [...] }`: everything it keeps about them, as it
 *   will be shown and exported;
 * - `POST /.well-known/shade/personal-data/erase` deletes it and answers `{ deleted: <count> }`.
 */

/** The paths that are the host's own on every service: a plain call never reaches them. */
const RESERVED_PREFIX = '/.well-known/shade/'
/** The personal data convention's paths, by what SHADE asks. */
const PERSONAL_DATA_PATHS = {
  find: `${RESERVED_PREFIX}personal-data/find`,
  erase: `${RESERVED_PREFIX}personal-data/erase`
} as const
type PersonalDataOperation = keyof typeof PERSONAL_DATA_PATHS

const CALL_DEFAULT_TIMEOUT_MS = 10_000
const CALL_MAX_TIMEOUT_MS = 60_000
const CALL_MAX_REQUEST_BYTES = 1024 * 1024
export const CALL_MAX_RESPONSE_BYTES = 5 * 1024 * 1024

/** The request headers a call may carry to a service; any other is refused. */
const REQUEST_HEADERS = ['accept', 'accept-language', 'content-type', 'if-match', 'if-modified-since', 'if-none-match'] as const
/** The answer's headers SHADE gets back; the others are dropped. */
const RESPONSE_HEADERS = ['cache-control', 'content-language', 'content-type', 'etag', 'last-modified', 'location'] as const

const Base64 = z.string().max(Math.ceil(CALL_MAX_REQUEST_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Send the body as base64')

/** A path on the service: `/predict?x=1`, never a scheme, a host, `..`, a backslash or the host's own paths. */
const CallPath = z.string().min(1).max(2048)
  .refine(path => path.startsWith('/') && !path.startsWith('//'), 'Give a path on the service, starting with one /')
  .refine(path => !/[\\\s#]/.test(path) && !/(?:^|\/)\.\.?(?:\/|\?|$)/.test(path.split('?')[0]!), 'Give a plain path: no backslash, space, fragment, . or ..')
  .refine(path => !path.toLowerCase().startsWith(RESERVED_PREFIX), `Paths under ${RESERVED_PREFIX} are the host's own`)

/** What SHADE sends to call a service: `POST /v1/services/:name/call`. */
export const ServiceCall = z.strictObject({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: CallPath,
  /** One of its declared ports; its first by default. */
  port: z.number().int().min(1024).max(65_535).optional(),
  headers: z.partialRecord(z.enum(REQUEST_HEADERS), z.string().max(1000)).default({}),
  /** The request's body, base64. */
  body: Base64.optional(),
  timeoutMs: z.number().int().min(100).max(CALL_MAX_TIMEOUT_MS).default(CALL_DEFAULT_TIMEOUT_MS)
})
export type ServiceCall = z.infer<typeof ServiceCall>

/** What the host answers: the service's status, its headers from the list, and its body, base64. */
interface CallAnswer {
  status: number
  headers: Record<string, string>
  body: string
}

/** A person, as SHADE names them to a service that keeps personal data: by address, or by user account ids. */
export const PersonalDataSubject = z.union([
  z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) }),
  z.strictObject({ userIds: z.array(z.string().min(1).max(100)).min(1).max(100) })
])
export type PersonalDataSubject = z.infer<typeof PersonalDataSubject>

/** What the convention's answers must be. */
const FindAnswer = z.object({ records: z.array(z.unknown()).max(10_000) })
const EraseAnswer = z.object({ deleted: z.number().int().min(0) })

/** What a call needs of the services: the address of a running one, and its log. */
export interface CallTarget {
  declarationOf(name: string): ServiceDeclaration
  address(name: string): Promise<string>
  noteCall(name: string, text: string): Promise<void>
}

const answerTooLarge = () => new HostError('BAD_GATEWAY', `The answer is larger than ${CALL_MAX_RESPONSE_BYTES / (1024 * 1024)} MB`)

/**
 * An answer's body, read up to the cap: past it the call fails rather than giving half an answer. A declared
 * `content-length` over the cap fails before anything is read. Keep in step with SHADE's `readCapped`
 * (`shade/kernel/read-capped.ts`), which this re-implements: SHADE's packages are not published, so the host cannot
 * import it. This one also stops at the call's timeout.
 */
async function readCapped(response: Response, signal: AbortSignal): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > CALL_MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw answerTooLarge()
  }
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    if (signal.aborted) throw signal.reason
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > CALL_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      throw answerTooLarge()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** A path with its escapes undone, as a service may read it; as it is when it cannot be decoded. */
function decodedPath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/** The service's port for a call: the one asked for if it is declared, else its first. */
function portOf(declaration: ServiceDeclaration, asked: number | undefined): number {
  if (asked !== undefined) {
    if (!declaration.ports.includes(asked)) throw new HostError('VALIDATION', `${declaration.name} does not serve port ${asked}`)
    return asked
  }
  const first = declaration.ports[0]
  if (first === undefined) throw new HostError('CONFLICT', `${declaration.name} serves no port: it cannot be called`)
  return first
}

/**
 * Forwards one call to a running service and answers what it said. `fetchImpl` is Node's `fetch` but in tests;
 * `reserved` lets the personal data convention reach its own paths. A service that cannot be reached, answers too much
 * or not in time is BAD_GATEWAY or TIMEOUT, in the service's log too.
 */
export async function forwardCall(target: CallTarget, name: string, call: ServiceCall, options: { fetchImpl?: typeof fetch, reserved?: boolean } = {}): Promise<CallAnswer> {
  const declaration = target.declarationOf(name)
  const port = portOf(declaration, call.port)
  const ip = await target.address(name)
  const body = call.body === undefined ? undefined : Buffer.from(call.body, 'base64')
  if (body && body.byteLength > CALL_MAX_REQUEST_BYTES) throw new HostError('VALIDATION', `The body is larger than ${CALL_MAX_REQUEST_BYTES / (1024 * 1024)} MB`)
  if (body && (call.method === 'GET' || call.method === 'HEAD')) throw new HostError('VALIDATION', `A ${call.method} call has no body`)
  const base = `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`
  const url = new URL(call.path, base)
  // Defence in depth: whatever the path, the call stays on this service's address and port, and a plain call never
  // reaches the host's own paths, however it is spelled (`/a/%2e%2e/.well-known/…`, `%2F`).
  if (url.origin !== new URL(base).origin) throw new HostError('VALIDATION', 'Give a path on the service')
  if (!options.reserved && decodedPath(url.pathname).toLowerCase().startsWith(RESERVED_PREFIX)) throw new HostError('VALIDATION', `Paths under ${RESERVED_PREFIX} are the host's own`)
  const logged = `${call.method} ${url.pathname}`
  const started = Date.now()
  const signal = AbortSignal.timeout(call.timeoutMs)
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      method: call.method,
      headers: call.headers,
      ...(body ? { body } : {}),
      redirect: 'manual',
      signal
    })
    const bytes = await readCapped(response, signal)
    const headers: Record<string, string> = {}
    for (const header of RESPONSE_HEADERS) {
      const value = response.headers.get(header)
      if (value !== null) headers[header] = value
    }
    await target.noteCall(name, `call ${logged}: ${response.status} in ${Date.now() - started} ms`)
    return { status: response.status, headers, body: Buffer.from(bytes).toString('base64') }
  } catch (error) {
    const timedOut = signal.aborted
    const reason = timedOut ? `no answer within ${call.timeoutMs} ms` : error instanceof HostError ? error.message : `${name} could not be reached`
    await target.noteCall(name, `call ${logged}: failed, ${reason}`)
    if (timedOut) throw new HostError('TIMEOUT', `${name} did not answer within ${call.timeoutMs} ms`)
    if (error instanceof HostError) throw error
    throw new HostError('BAD_GATEWAY', `${name} could not be reached on port ${port}`)
  }
}

/**
 * Asks a service that keeps personal data to find or erase what it keeps about one person (decision 0018), on its
 * fixed path, and checks the answer. CONFLICT for a service that declares no personal data, or keeps it the other way
 * (by address where SHADE named user ids, or the reverse); BAD_GATEWAY for an answer that is not the convention's.
 */
export async function personalData(target: CallTarget, name: string, operation: PersonalDataOperation, subject: PersonalDataSubject, options: { fetchImpl?: typeof fetch } = {}): Promise<{ records: unknown[] } | { deleted: number }> {
  const kept = target.declarationOf(name).capabilities.personalData?.kept
  if (!kept) throw new HostError('CONFLICT', `${name} declares no personal data`)
  const byUser = 'userIds' in subject
  if ((kept === 'user') !== byUser) throw new HostError('VALIDATION', kept === 'user' ? `${name} keeps personal data by user id: send userIds` : `${name} keeps personal data by email address: send email`)
  const answer = await forwardCall(target, name, {
    method: 'POST',
    path: PERSONAL_DATA_PATHS[operation],
    headers: { 'content-type': 'application/json', 'accept': 'application/json' },
    body: Buffer.from(JSON.stringify(subject)).toString('base64'),
    timeoutMs: CALL_MAX_TIMEOUT_MS
  }, { ...options, reserved: true })
  if (answer.status !== 200) throw new HostError('BAD_GATEWAY', `${name} answered ${operation} with status ${answer.status}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(answer.body, 'base64').toString('utf8'))
  } catch {
    throw new HostError('BAD_GATEWAY', `${name} answered ${operation} with something that is not JSON`)
  }
  const checked = operation === 'find' ? FindAnswer.safeParse(parsed) : EraseAnswer.safeParse(parsed)
  if (!checked.success) throw new HostError('BAD_GATEWAY', operation === 'find' ? `${name} answered find without { records: [...] }` : `${name} answered erase without { deleted: <count> }`)
  return operation === 'find' ? { records: (checked.data as z.infer<typeof FindAnswer>).records } : { deleted: (checked.data as z.infer<typeof EraseAnswer>).deleted }
}
