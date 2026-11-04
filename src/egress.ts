import { timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { connect, isIP, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { isInternalAddress } from './networks.js'

/*
 * The services' one way out (decision 0024 point 7; plan step H4): an HTTP CONNECT proxy in the host, under the rules
 * of SHADE's kernel/outbound.ts.
 * - A service's network is internal: it reaches the internet only through this proxy, named in its HTTPS_PROXY with
 *   its own name and token.
 * - Only the hosts its declaration names, over port 443. No plain HTTP, no addresses, no other port.
 * - The name is resolved here, once, and every address it gives must be public (`isInternalAddress`). The tunnel goes
 *   to the address that was checked, never to a second lookup, so DNS rebinding cannot swap it. TLS stays end to end:
 *   the service checks the certificate against the name.
 * - A redirect to another host is a new CONNECT from the service, checked like the first: hop by hop.
 */

export const EGRESS_PORT = 443
const CONNECT_TIMEOUT_MS = 10_000
/** A tunnel with no traffic for this long is closed. */
const IDLE_TIMEOUT_MS = 5 * 60_000
/** The most tunnels one service holds at once. */
const MAX_TUNNELS = 100

/** Why a CONNECT was refused. */
export type EgressRefusal = 'auth' | 'scheme' | 'port' | 'address' | 'host' | 'internal' | 'unresolved' | 'connection' | 'busy'

/** What the proxy needs to know of a service: its token and the hosts it declared. */
export interface EgressGrant {
  token: string
  hosts: readonly string[]
}

export interface EgressOptions {
  /** The grant of a service by name, or nothing when it is unknown or not running. */
  grantOf: (service: string) => EgressGrant | undefined
  /** Each decision, for the service's log. */
  onDecision?: (service: string | undefined, line: string) => void
  /** Resolves a name to every address (default: the system's resolver). Tests give their own. */
  resolve?: (host: string) => Promise<string[]>
  /** Where the tunnel to a checked address really goes (tests: a local server). */
  dial?: (address: string, port: number) => { host: string, port: number }
}

const resolveHost = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map(entry => entry.address)

const sameText = (a: string, b: string) => {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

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

const REASONS: Record<EgressRefusal, [number, string]> = {
  auth: [407, 'Proxy Authentication Required'],
  scheme: [403, 'Only HTTPS goes out, through CONNECT'],
  port: [403, 'Only port 443 goes out'],
  address: [403, 'Name a host, not an address'],
  host: [403, 'This host is not in the service\'s declaration'],
  internal: [403, 'This host has an address inside a private network'],
  unresolved: [502, 'This host was not found'],
  connection: [502, 'This host could not be reached'],
  busy: [429, 'Too many connections at once']
}

/** Answers a refusal and closes the connection. */
function refuse(socket: Duplex, reason: EgressRefusal): void {
  const [status, text] = REASONS[reason]
  const extra = reason === 'auth' ? 'Proxy-Authenticate: Basic realm="shade-host"\r\n' : ''
  socket.end(`HTTP/1.1 ${status} ${status === 407 ? 'Proxy Authentication Required' : status === 429 ? 'Too Many Requests' : status === 502 ? 'Bad Gateway' : 'Forbidden'}\r\n${extra}Content-Type: text/plain\r\nConnection: close\r\n\r\n${text}\n`)
}

export class EgressProxy {
  readonly server: Server
  private readonly tunnels = new Map<string, number>()

  constructor(private readonly options: EgressOptions) {
    this.server = createServer((request, response) => {
      // Plain HTTP through the proxy: refused, only HTTPS goes out.
      const credentials = credentialsOf(request)
      this.options.onDecision?.(credentials?.service, `egress refused ${request.method} ${safeTarget(request.url)}: not HTTPS`)
      response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }).end(`${REASONS.scheme[1]}\n`)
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

  private async tunnel(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const credentials = credentialsOf(request)
    const grant = credentials ? this.options.grantOf(credentials.service) : undefined
    if (!credentials || !grant || !sameText(credentials.token, grant.token)) {
      this.options.onDecision?.(undefined, `egress refused ${safeTarget(request.url)}: no valid service token`)
      return refuse(socket, 'auth')
    }
    const service = credentials.service
    const decide = (reason: EgressRefusal | undefined, target: string) => {
      this.options.onDecision?.(service, reason ? `egress refused ${target}: ${REASONS[reason][1].toLowerCase()}` : `egress allowed ${target}`)
      if (reason) refuse(socket, reason)
    }

    // The target: `host:443`. A host in brackets is an IPv6 address.
    const target = request.url ?? ''
    const match = /^(\[[^\]]*\]|[^:[\]]+):(\d{1,5})$/.exec(target)
    if (!match) return decide('address', safeTarget(target))
    const host = match[1]!.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
    if (Number(match[2]) !== EGRESS_PORT) return decide('port', safeTarget(target))
    if (isIP(host)) return decide('address', safeTarget(target))
    if (!grant.hosts.includes(host)) return decide('host', safeTarget(target))

    let addresses: string[]
    try {
      addresses = await (this.options.resolve ?? resolveHost)(host)
    } catch {
      return decide('unresolved', safeTarget(target))
    }
    if (!addresses.length) return decide('unresolved', safeTarget(target))
    if (addresses.some(isInternalAddress)) return decide('internal', safeTarget(target))
    if ((this.tunnels.get(service) ?? 0) >= MAX_TUNNELS) return decide('busy', safeTarget(target))

    const address = addresses[0]!
    const dial = this.options.dial?.(address, EGRESS_PORT) ?? { host: address, port: EGRESS_PORT }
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
      decide(undefined, `${host}:${EGRESS_PORT} (${address})`)
      upstream.setTimeout(IDLE_TIMEOUT_MS)
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')))
    upstream.on('error', () => {
      if (!open) decide('connection', safeTarget(target))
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
