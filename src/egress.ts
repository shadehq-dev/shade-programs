import { lookup } from 'node:dns/promises'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { sameText } from './constant-time.js'
import { isInternalAddress } from './networks.js'

/*
 * The services' one way out (decision 0002 point 14.7; plan step H4): an HTTP CONNECT proxy in the host, under the rules
 * of SHADE's kernel/outbound.ts.
 * - A service's network is internal: it reaches the internet only through this proxy, named in its HTTPS_PROXY with
 *   its own name and token.
 * - Only the hosts its declaration names, over port 443. No plain HTTP, no addresses, no other port.
 * - The name is resolved here, once, and every address it gives must be public (`isInternalAddress`). The tunnel goes
 *   to the address that was checked, never to a second lookup, so DNS rebinding cannot swap it. TLS stays end to end:
 *   the service checks the certificate against the name.
 * - A redirect to another host is a new CONNECT from the service, checked like the first: hop by hop.
 * - One exception (step H6): the service's own SHADE instance, the origin of the host's SHADE_API_URL. A CONNECT to
 *   exactly its host and port is allowed even when its address is private and its port is not 443 (on Coolify it is
 *   usually an internal address), and when that origin is plain http, a plain HTTP request to exactly that origin is
 *   forwarded (redirects are answered, never followed). The service's token on SHADE's API limits what it can do there.
 *   Nothing else is loosened.
 */

const EGRESS_PORT = 443
const CONNECT_TIMEOUT_MS = 10_000
/** A tunnel with no traffic for this long is closed. */
const IDLE_TIMEOUT_MS = 5 * 60_000
/** The most tunnels one service holds at once. */
const MAX_TUNNELS = 100

/** How long a forwarded plain HTTP request to SHADE's API may wait without traffic. */
const API_TIMEOUT_MS = 60_000

/** Headers that belong to one hop, never forwarded (RFC 9110), with the proxy's own. */
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

/** Headers without the hop-by-hop ones, nor those `Connection` names. */
function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const named = String(headers.connection ?? '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean)
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_HEADERS.has(name) && !named.includes(name)))
}

/** The SHADE instance's origin, as the proxy compares it: scheme, host (no brackets, lowercase) and port. */
interface ApiOrigin {
  protocol: 'http:' | 'https:'
  host: string
  port: number
  origin: string
}

function apiOriginOf(url: string): ApiOrigin {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('SHADE_API_URL must be http or https')
  return {
    protocol: parsed.protocol,
    host: parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
    port: parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80,
    origin: parsed.origin
  }
}

/** Why a CONNECT was refused. */
type EgressRefusal = 'auth' | 'scheme' | 'port' | 'address' | 'host' | 'internal' | 'unresolved' | 'connection' | 'busy'

/** What the proxy needs to know of a service: its token and the hosts it declared. */
interface EgressGrant {
  token: string
  hosts: readonly string[]
}

interface EgressOptions {
  /** The grant of a service by name, or nothing when it is unknown or not running. */
  grantOf: (service: string) => EgressGrant | undefined
  /** The SHADE instance's API (the host's SHADE_API_URL): its origin is the one the services may always reach. */
  apiOrigin?: string
  /** Each decision, for the service's log. */
  onDecision?: (service: string | undefined, line: string) => void
  /** Resolves a name to every address (default: the system's resolver). Tests give their own. */
  resolve?: (host: string) => Promise<string[]>
  /** Where the tunnel to a checked address really goes (tests: a local server). */
  dial?: (address: string, port: number) => { host: string, port: number }
}

const resolveHost = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map(entry => entry.address)

/** The service and token in a `Proxy-Authorization: Basic …` header. */
function credentialsOf(request: IncomingMessage): { service: string, token: string } | undefined {
  const header = request.headers['proxy-authorization']
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return undefined
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 1) return undefined
  try {
    return { service: decodeURIComponent(decoded.slice(0, colon)), token: decodeURIComponent(decoded.slice(colon + 1)) }
  } catch {
    return undefined
  }
}

/** Each refusal's status, the phrase of its status line, and the text it answers with. */
const REASONS: Record<EgressRefusal, { status: number, phrase: string, text: string }> = {
  auth: { status: 407, phrase: 'Proxy Authentication Required', text: 'Proxy Authentication Required' },
  scheme: { status: 403, phrase: 'Forbidden', text: 'Only HTTPS goes out, through CONNECT' },
  port: { status: 403, phrase: 'Forbidden', text: 'Only port 443 goes out' },
  address: { status: 403, phrase: 'Forbidden', text: 'Name a host, not an address' },
  host: { status: 403, phrase: 'Forbidden', text: "This host is not in the service's declaration" },
  internal: { status: 403, phrase: 'Forbidden', text: 'This host has an address inside a private network' },
  unresolved: { status: 502, phrase: 'Bad Gateway', text: 'This host was not found' },
  connection: { status: 502, phrase: 'Bad Gateway', text: 'This host could not be reached' },
  busy: { status: 429, phrase: 'Too Many Requests', text: 'Too many connections at once' }
}

/** Answers a refusal and closes the connection. */
function refuse(socket: Duplex, reason: EgressRefusal): void {
  const { status, phrase, text } = REASONS[reason]
  const extra = reason === 'auth' ? 'Proxy-Authenticate: Basic realm="shade-services"\r\n' : ''
  socket.end(`HTTP/1.1 ${status} ${phrase}\r\n${extra}Content-Type: text/plain\r\nConnection: close\r\n\r\n${text}\n`)
}

export class EgressProxy {
  readonly server: Server
  private readonly tunnels = new Map<string, number>()
  private readonly api: ApiOrigin | undefined

  constructor(private readonly options: EgressOptions) {
    this.api = options.apiOrigin ? apiOriginOf(options.apiOrigin) : undefined
    this.server = createServer((request, response) => {
      // Plain HTTP through the proxy: refused, only HTTPS goes out; except to SHADE's API when it is plain http.
      if (this.forwardToApi(request, response)) return
      const credentials = credentialsOf(request)
      this.options.onDecision?.(credentials?.service, `egress refused ${request.method} ${safeTarget(request.url)}: not HTTPS`)
      response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end(`${REASONS.scheme.text}\n`)
    })
    this.server.on('connect', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => {})
      this.tunnel(request, socket, head).catch(() => refuse(socket, 'connection'))
    })
  }

  /** Listens on `port` (0: any free port), and answers the port it got. */
  listen(port: number, host = '0.0.0.0'): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, host, () => {
        const address = this.server.address()
        resolve(typeof address === 'object' && address ? address.port : port)
      })
    })
  }

  close(): Promise<void> {
    return new Promise(resolve => this.server.close(() => resolve()))
  }

  /** A running service's name when the request carries its valid token. */
  private serviceOf(request: IncomingMessage): string | undefined {
    const credentials = credentialsOf(request)
    const grant = credentials ? this.options.grantOf(credentials.service) : undefined
    return credentials && grant && sameText(credentials.token, grant.token) ? credentials.service : undefined
  }

  /**
   * A plain HTTP request to SHADE's API, when its origin is plain http: forwarded to exactly that origin, with the
   * service's token checked, the hop-by-hop headers and the proxy's own dropped, streamed both ways. False when the
   * request is not one: it is then refused as any plain HTTP.
   */
  private forwardToApi(request: IncomingMessage, response: ServerResponse): boolean {
    const api = this.api
    if (api?.protocol !== 'http:') return false
    let url: URL
    try {
      url = new URL(request.url ?? '')
    } catch {
      return false
    }
    if (url.origin !== api.origin || url.username || url.password) return false
    // The path without its query, for the log.
    const target = `${request.method} ${api.origin}${url.pathname}`.slice(0, 300)
    const service = this.serviceOf(request)
    if (!service) {
      this.options.onDecision?.(undefined, `egress refused ${target}: no valid service token`)
      response.writeHead(407, { 'proxy-authenticate': 'Basic realm="shade-services"', 'content-type': 'text/plain', 'connection': 'close' }).end(`${REASONS.auth.text}\n`)
      return true
    }
    const dial = this.options.dial?.(api.host, api.port) ?? { host: api.host, port: api.port }
    const upstream = httpRequest({
      host: dial.host,
      port: dial.port,
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...endToEnd(request.headers), host: url.host },
      timeout: API_TIMEOUT_MS
    }, (answer) => {
      this.options.onDecision?.(service, `egress allowed SHADE's API ${target}: ${answer.statusCode}`)
      response.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers))
      answer.pipe(response)
      answer.on('error', () => response.destroy())
    })
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')))
    upstream.on('error', () => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      this.options.onDecision?.(service, `egress refused ${target}: SHADE's API could not be reached`)
      response.writeHead(502, { 'content-type': 'text/plain', 'connection': 'close' }).end(`${REASONS.connection.text}\n`)
    })
    request.setTimeout(API_TIMEOUT_MS, () => upstream.destroy(new Error('timeout')))
    request.pipe(upstream)
    return true
  }

  private async tunnel(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const service = this.serviceOf(request)
    if (!service) {
      this.options.onDecision?.(undefined, `egress refused ${safeTarget(request.url)}: no valid service token`)
      return refuse(socket, 'auth')
    }
    const hosts = this.options.grantOf(service)?.hosts ?? []
    const decide = (reason: EgressRefusal | undefined, target: string) => {
      this.options.onDecision?.(service, reason ? `egress refused ${target}: ${REASONS[reason].text.toLowerCase()}` : `egress allowed ${target}`)
      if (reason) refuse(socket, reason)
    }

    // The target: `host:443`. A host in brackets is an IPv6 address.
    const target = request.url ?? ''
    const match = /^(\[[^\]]*\]|[^:[\]]+):(\d{1,5})$/.exec(target)
    if (!match) return decide('address', safeTarget(target))
    const host = match[1]!.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
    // The service's own SHADE instance: exactly its host and port, wherever its address is.
    if (this.api && host === this.api.host && Number(match[2]) === this.api.port) return this.open(service, host, this.api.port, `SHADE's API ${host}:${this.api.port}`, socket, head, decide)
    if (Number(match[2]) !== EGRESS_PORT) return decide('port', safeTarget(target))
    if (isIP(host)) return decide('address', safeTarget(target))
    if (!hosts.includes(host)) return decide('host', safeTarget(target))

    let addresses: string[]
    try {
      addresses = await (this.options.resolve ?? resolveHost)(host)
    } catch {
      return decide('unresolved', safeTarget(target))
    }
    if (!addresses.length) return decide('unresolved', safeTarget(target))
    if (addresses.some(isInternalAddress)) return decide('internal', safeTarget(target))
    return this.open(service, addresses[0]!, EGRESS_PORT, `${host}:${EGRESS_PORT} (${addresses[0]!})`, socket, head, decide)
  }

  /** Opens the tunnel to a checked address and pipes it both ways; `label` is what the log says of it. */
  private open(service: string, address: string, port: number, label: string, socket: Duplex, head: Buffer, decide: (reason: EgressRefusal | undefined, target: string) => void): void {
    if ((this.tunnels.get(service) ?? 0) >= MAX_TUNNELS) return decide('busy', label)
    const dial = this.options.dial?.(address, port) ?? { host: address, port }
    const upstream: Socket = connect({ host: dial.host, port: dial.port })
    upstream.setTimeout(CONNECT_TIMEOUT_MS)
    let open = false
    let wasOpen = false
    const opened = () => {
      this.tunnels.set(service, (this.tunnels.get(service) ?? 0) + 1)
      open = true
      wasOpen = true
    }
    const closed = () => {
      if (!open) return
      open = false
      this.tunnels.set(service, Math.max(0, (this.tunnels.get(service) ?? 1) - 1))
    }
    upstream.once('connect', () => {
      opened()
      decide(undefined, label)
      upstream.setTimeout(IDLE_TIMEOUT_MS)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')))
    upstream.on('error', () => {
      if (!open) decide('connection', label)
      else socket.destroy()
    })
    upstream.on('close', () => {
      closed()
      if (wasOpen) socket.destroy()
    })
    socket.on('close', () => upstream.destroy())
  }
}

/** A target for a log line: the host and port only, cut short. */
function safeTarget(target: string | undefined): string {
  const text = (target ?? '').replace(/[^\w.:[\]/-]/g, '?')
  if (text.includes('://')) {
    try {
      const url = new URL(text)
      return `${url.protocol}//${url.host}`.slice(0, 200)
    } catch {}
  }
  return text.slice(0, 200)
}
