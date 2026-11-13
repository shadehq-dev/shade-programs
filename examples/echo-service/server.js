// echo: a test service for shade-services (SHADE's decision 0002 point 14, plan step H6). Node's standard library only.
//
// It serves one port and shows what a service on the host can do:
// - GET  /health                      whether it answers
// - GET  /echo, POST /echo            the method, path and body it was sent (a call from SHADE through the host)
// - GET  /shade                       reads SHADE's content API with its injected SHADE_API_URL and SHADE_TOKEN
// - GET  /outbound?host=example.com   one https call to a host through the host's egress proxy
// - POST /notes                       keeps a note about a person, { email, text }: in memory only, gone on restart
// - POST /.well-known/shade/personal-data/find, .../erase
//                                     the personal data convention: { email } -> { records } or { deleted }
// One line per request goes to its output, with the method, the path without its query, the status and the time:
// never a token, a body or an email address.

import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'

const PORT = Number(process.env.PORT || 8080)
const MAX_BODY_BYTES = 1024 * 1024
const MAX_ANSWER_BYTES = 1024 * 1024
const TIMEOUT_MS = 10_000

/** The notes, by email address (lowercase). In memory: a restart forgets them, which is fine for a test service. */
const notes = new Map()

/** The proxy for a target URL, from the variables the host gives (HTTP_PROXY for http, HTTPS_PROXY for https). */
function proxyFor(target) {
  const value = target.protocol === 'https:'
    ? process.env.HTTPS_PROXY || process.env.https_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy
  if (!value) return undefined
  const proxy = new URL(value)
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return { host: proxy.hostname, port: Number(proxy.port || 80), authorization: `Basic ${Buffer.from(credentials).toString('base64')}` }
}

/** Reads a stream's text, at most `limit` bytes. */
function readText(stream, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    stream.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        stream.destroy()
        reject(new Error('too large'))
        return
      }
      chunks.push(chunk)
    })
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    stream.on('error', reject)
  })
}

/**
 * A GET through the host's egress proxy, as most HTTP clients do it: plain http as an absolute-form request to the proxy,
 * https through a CONNECT tunnel with TLS inside it. Answers `{ status, text, refusedByProxy }`.
 */
function get(url, headers = {}) {
  const target = new URL(url)
  const proxy = proxyFor(target)
  return new Promise((resolve, reject) => {
    const done = answer => readText(answer, MAX_ANSWER_BYTES).then(text => resolve({ status: answer.statusCode, text, refusedByProxy: false }), reject)
    if (!proxy) {
      // No proxy: a service on the host always has one, so this is for running it alone.
      const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, { headers, timeout: TIMEOUT_MS }, done)
      request.on('timeout', () => request.destroy(new Error('timeout')))
      request.on('error', reject)
      request.end()
      return
    }
    if (target.protocol === 'http:') {
      const request = httpRequest({ host: proxy.host, port: proxy.port, method: 'GET', path: target.href, headers: { ...headers, 'host': target.host, 'proxy-authorization': proxy.authorization }, timeout: TIMEOUT_MS }, done)
      request.on('timeout', () => request.destroy(new Error('timeout')))
      request.on('error', reject)
      request.end()
      return
    }
    const authority = `${target.hostname}:${target.port || 443}`
    const tunnel = httpRequest({ host: proxy.host, port: proxy.port, method: 'CONNECT', path: authority, headers: { 'host': authority, 'proxy-authorization': proxy.authorization }, timeout: TIMEOUT_MS })
    tunnel.on('timeout', () => tunnel.destroy(new Error('timeout')))
    tunnel.on('error', reject)
    tunnel.on('connect', (answer, socket, head) => {
      if (answer.statusCode !== 200) {
        // The proxy refused: its reason is the rest of what it sent.
        let text = head.toString('utf8')
        socket.on('data', (chunk) => { text += chunk.toString('utf8') })
        socket.on('close', () => resolve({ status: answer.statusCode, text: text.trim(), refusedByProxy: true }))
        socket.on('error', () => resolve({ status: answer.statusCode, text: text.trim(), refusedByProxy: true }))
        return
      }
      const request = httpsRequest({
        host: target.hostname,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { ...headers, host: target.host },
        timeout: TIMEOUT_MS,
        createConnection: () => tlsConnect({ socket, servername: target.hostname })
      }, done)
      request.on('timeout', () => request.destroy(new Error('timeout')))
      request.on('error', reject)
      request.end()
    })
    tunnel.end()
  })
}

/** A host name to call, such as example.com: nothing else. */
const HOST_NAME = /^(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/

const routes = {
  'GET /health': async () => [200, { ok: true }],

  'GET /echo': async (request, url, body) => [200, { method: request.method, path: url.pathname, query: url.search, body }],
  'POST /echo': async (request, url, body) => [200, { method: request.method, path: url.pathname, query: url.search, body }],

  'GET /shade': async () => {
    const api = process.env.SHADE_API_URL
    const token = process.env.SHADE_TOKEN
    if (!api || !token) return [503, { error: 'SHADE_API_URL and SHADE_TOKEN are not set: the host gives them when SHADE starts the service' }]
    const answer = await get(`${api.replace(/\/+$/, '')}/api/v1/content/site`, { authorization: `Bearer ${token}`, accept: 'application/json' })
    let summary
    try {
      const site = JSON.parse(answer.text)
      summary = { keys: Object.keys(site ?? {}).slice(0, 20), ...(typeof site?.name === 'string' ? { name: site.name } : {}) }
    } catch {
      summary = { text: answer.text.slice(0, 200) }
    }
    return [200, { api, status: answer.status, refusedByProxy: answer.refusedByProxy, summary }]
  },

  'GET /outbound': async (request, url) => {
    const host = (url.searchParams.get('host') || 'example.com').toLowerCase()
    if (!HOST_NAME.test(host)) return [400, { error: 'Give a host name, such as example.com' }]
    try {
      const answer = await get(`https://${host}/`)
      return [200, { host, status: answer.status, refusedByProxy: answer.refusedByProxy, ...(answer.refusedByProxy ? { reason: answer.text.slice(0, 200) } : {}) }]
    } catch (error) {
      return [502, { host, error: error.message }]
    }
  },

  'POST /notes': async (request, url, body) => {
    const { email, text } = parseJson(body)
    if (typeof email !== 'string' || !email.includes('@') || typeof text !== 'string' || !text) return [400, { error: 'Send { email, text }' }]
    const key = email.trim().toLowerCase()
    const kept = notes.get(key) ?? []
    kept.push({ text: text.slice(0, 1000), at: new Date().toISOString() })
    notes.set(key, kept)
    return [201, { kept: kept.length }]
  },

  'POST /.well-known/shade/personal-data/find': async (request, url, body) => {
    const subject = parseJson(body)
    if (typeof subject.email !== 'string') return [200, { records: [] }]
    return [200, { records: (notes.get(subject.email.trim().toLowerCase()) ?? []).map(note => ({ kind: 'note', ...note })) }]
  },

  'POST /.well-known/shade/personal-data/erase': async (request, url, body) => {
    const subject = parseJson(body)
    if (typeof subject.email !== 'string') return [200, { deleted: 0 }]
    const key = subject.email.trim().toLowerCase()
    const deleted = notes.get(key)?.length ?? 0
    notes.delete(key)
    return [200, { deleted }]
  }
}

function parseJson(text) {
  try {
    const value = JSON.parse(text || '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

const server = createServer(async (request, response) => {
  const started = Date.now()
  const url = new URL(request.url ?? '/', 'http://echo')
  let status = 500
  try {
    const body = await readText(request, MAX_BODY_BYTES)
    const route = routes[`${request.method} ${url.pathname}`]
    const [code, value] = route ? await route(request, url, body) : [404, { error: 'Not found' }]
    status = code
    response.writeHead(code, { 'content-type': 'application/json' }).end(`${JSON.stringify(value)}\n`)
  } catch (error) {
    status = error.message === 'too large' ? 413 : 500
    if (!response.headersSent) response.writeHead(status, { 'content-type': 'application/json' }).end(`${JSON.stringify({ error: status === 413 ? 'Too large' : 'It failed' })}\n`)
  }
  console.log(`${new Date().toISOString()} ${request.method} ${url.pathname} ${status} ${Date.now() - started}ms`)
})

server.listen(PORT, '0.0.0.0', () => console.log(`echo listening on ${PORT}`))
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)))
