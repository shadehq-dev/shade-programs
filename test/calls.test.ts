import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { CALL_MAX_RESPONSE_BYTES, forwardCall, personalData, ServiceCall, type CallTarget } from '../src/calls.js'
import { ServiceDeclaration } from '../src/declaration.js'
import type { Recorder } from '../src/oversight.js'
import type { CommandResult, ContainerRuntime } from '../src/runtime.js'
import { ServiceManager, TRIVY_IMAGE } from '../src/services.js'
import { Store } from '../src/store.js'

const SHADE_TOKEN = `shd_${'s'.repeat(40)}`
const image = `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`
const declaration = ServiceDeclaration.parse({
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1, memoryMb: 512, diskMb: 1024 },
  ports: [8080, 9090],
  capabilities: { personalData: { purpose: 'Saved quotes', kept: 'person' } }
})

/** A target with one running service at 172.30.0.5, whose log is kept in `lines`. */
function target(service: ServiceDeclaration = declaration) {
  const lines: string[] = []
  const at: CallTarget = {
    declarationOf: () => service,
    address: async () => '172.30.0.5',
    noteCall: async (_name, text) => {
      lines.push(text)
    }
  }
  return { at, lines }
}

/** A stand-in for `fetch` that records what it was asked and answers `answer`. */
function fakeFetch(answer: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const asked: { url: URL, init: RequestInit }[] = []
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    asked.push({ url, init })
    return answer(url, init)
  }) as unknown as typeof fetch
  return { fetchImpl, asked }
}

const call = (input: unknown) => ServiceCall.parse(input)
const base64 = (text: string) => Buffer.from(text).toString('base64')
const text = (body: string) => Buffer.from(body, 'base64').toString('utf8')

describe('a call to a service (decision 0024 point 5)', () => {
  it('goes to the running service\'s declared port on its own network, and answers what it said', async () => {
    const { at, lines } = target()
    const { fetchImpl, asked } = fakeFetch(() => new Response('{"price":12}', { status: 201, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'x-internal': 'yes', 'etag': '"1"' } }))
    const answer = await forwardCall(at, 'price-model', call({ method: 'POST', path: '/predict?token=secret', headers: { 'content-type': 'application/json' }, body: base64('{"size":3}') }), { fetchImpl })
    expect(answer).toEqual({ status: 201, headers: { 'content-type': 'application/json', 'etag': '"1"' }, body: base64('{"price":12}') })
    expect(asked[0]!.url.href).toBe('http://172.30.0.5:8080/predict?token=secret')
    expect(asked[0]!.init).toMatchObject({ method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' } })
    expect(Buffer.from(asked[0]!.init.body as Uint8Array).toString()).toBe('{"size":3}')
    // The log never keeps the query: it can hold a secret.
    expect(lines).toEqual([expect.stringMatching(/^call POST \/predict: 201 in \d+ ms$/)])

    await forwardCall(at, 'price-model', call({ method: 'GET', path: '/health', port: 9090 }), { fetchImpl })
    expect(asked[1]!.url.href).toBe('http://172.30.0.5:9090/health')
  })

  it('returns a redirect as it is, never following it', async () => {
    const { fetchImpl } = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }))
    expect(await forwardCall(target().at, 'price-model', call({ method: 'GET', path: '/old' }), { fetchImpl })).toMatchObject({ status: 302, headers: { location: 'http://169.254.169.254/' } })
  })

  it('refuses another port, a service without one, a body on GET, and anything but a plain path', async () => {
    const { fetchImpl, asked } = fakeFetch(() => new Response('ok'))
    await expect(forwardCall(target().at, 'price-model', call({ method: 'GET', path: '/', port: 2375 }), { fetchImpl })).rejects.toMatchObject({ code: 'VALIDATION', message: 'price-model does not serve port 2375' })
    await expect(forwardCall(target(ServiceDeclaration.parse({ ...declaration, ports: [], capabilities: {} })).at, 'price-model', call({ method: 'GET', path: '/' }), { fetchImpl })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(forwardCall(target().at, 'price-model', call({ method: 'GET', path: '/', body: base64('x') }), { fetchImpl })).rejects.toMatchObject({ code: 'VALIDATION' })
    for (const path of ['http://example.com/', '//example.com/', 'predict', '/a/../b', '/a\\b', '/a#b', '/.well-known/shade/personal-data/erase', '/.WELL-KNOWN/shade/x']) {
      expect(ServiceCall.safeParse({ method: 'GET', path }).success, path).toBe(false)
    }
    expect(ServiceCall.safeParse({ method: 'GET', path: '/', headers: { authorization: 'Bearer x' } }).success).toBe(false)
    expect(ServiceCall.safeParse({ method: 'CONNECT', path: '/' }).success).toBe(false)
    // However it is spelled, a plain call never reaches the host's own paths.
    for (const path of ['/a/%2e%2e/.well-known/shade/personal-data/erase', '/%2Ewell-known%2Fshade%2Fpersonal-data%2Ferase']) {
      await expect(forwardCall(target().at, 'price-model', call({ method: 'POST', path }), { fetchImpl }), path).rejects.toMatchObject({ code: 'VALIDATION' })
    }
    expect(asked).toEqual([])
  })

  it('fails a service that cannot be reached, answers too much or not in time, and logs it', async () => {
    const { at, lines } = target()
    const unreachable = fakeFetch(() => Promise.reject(new TypeError('fetch failed')))
    await expect(forwardCall(at, 'price-model', call({ method: 'GET', path: '/' }), unreachable)).rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'price-model could not be reached on port 8080' })
    const large = fakeFetch(() => new Response(new Uint8Array(CALL_MAX_RESPONSE_BYTES + 1)))
    await expect(forwardCall(at, 'price-model', call({ method: 'GET', path: '/big' }), large)).rejects.toMatchObject({ code: 'BAD_GATEWAY', message: 'The answer is larger than 5 MB' })
    const slow = fakeFetch((_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason))))
    await expect(forwardCall(at, 'price-model', call({ method: 'GET', path: '/slow', timeoutMs: 100 }), slow)).rejects.toMatchObject({ code: 'TIMEOUT', message: 'price-model did not answer within 100 ms' })
    expect(lines).toEqual(['call GET /: failed, price-model could not be reached', 'call GET /big: failed, The answer is larger than 5 MB', 'call GET /slow: failed, no answer within 100 ms'])
  })

  it('reaches a real server over HTTP', async () => {
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end(`${request.method} ${request.url} ${request.headers['accept-language']} ${body}`)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const at: CallTarget = { declarationOf: () => ServiceDeclaration.parse({ ...declaration, ports: [port] }), address: async () => '127.0.0.1', noteCall: async () => {} }
      const answer = await forwardCall(at, 'price-model', call({ method: 'PUT', path: '/items/1', headers: { 'accept-language': 'nl' }, body: base64('hello') }))
      expect(answer.status).toBe(200)
      expect(text(answer.body)).toBe('PUT /items/1 nl hello')
    } finally {
      server.close()
    }
  })
})

describe('personal data through the host (decision 0018)', () => {
  it('asks the fixed paths with the person, and checks the answers', async () => {
    const { fetchImpl, asked } = fakeFetch(url => new Response(JSON.stringify(url.pathname.endsWith('/find') ? { records: [{ quote: 12 }] } : { deleted: 2 })))
    expect(await personalData(target().at, 'price-model', 'find', { email: 'ann@example.org' }, { fetchImpl })).toEqual({ records: [{ quote: 12 }] })
    expect(await personalData(target().at, 'price-model', 'erase', { email: 'ann@example.org' }, { fetchImpl })).toEqual({ deleted: 2 })
    expect(asked.map(({ url, init }) => [init.method, url.pathname, Buffer.from(init.body as Uint8Array).toString()])).toEqual([
      ['POST', '/.well-known/shade/personal-data/find', '{"email":"ann@example.org"}'],
      ['POST', '/.well-known/shade/personal-data/erase', '{"email":"ann@example.org"}']
    ])
  })

  it('names the person the way the service keeps them, and only for a service that keeps personal data', async () => {
    const { fetchImpl, asked } = fakeFetch(() => new Response('{"records":[]}'))
    await expect(personalData(target().at, 'price-model', 'find', { userIds: ['u1'] }, { fetchImpl })).rejects.toMatchObject({ code: 'VALIDATION', message: 'price-model keeps personal data by email address: send email' })
    const byUser = target(ServiceDeclaration.parse({ ...declaration, capabilities: { personalData: { purpose: 'Quotes', kept: 'user' } } }))
    await expect(personalData(byUser.at, 'price-model', 'find', { email: 'ann@example.org' }, { fetchImpl })).rejects.toMatchObject({ code: 'VALIDATION' })
    expect(await personalData(byUser.at, 'price-model', 'find', { userIds: ['u1'] }, { fetchImpl })).toEqual({ records: [] })
    await expect(personalData(target(ServiceDeclaration.parse({ ...declaration, capabilities: {} })).at, 'price-model', 'find', { email: 'ann@example.org' }, { fetchImpl })).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(asked).toHaveLength(1)
  })

  it('refuses an answer that is not the convention\'s', async () => {
    for (const answer of [new Response('{"deleted":"all"}'), new Response('not json'), new Response('{}', { status: 404 })]) {
      const { fetchImpl } = fakeFetch(() => answer)
      await expect(personalData(target().at, 'price-model', 'erase', { email: 'ann@example.org' }, { fetchImpl })).rejects.toMatchObject({ code: 'BAD_GATEWAY' })
    }
  })
})

describe('the calls API', () => {
  const token = 't'.repeat(40)
  const headers = { 'content-type': 'application/json', 'authorization': `Bearer ${token}` }

  /** A Docker that runs everything, with the container at 172.30.0.5 on its own network. */
  function setup() {
    const commands: string[][] = []
    const runtime: ContainerRuntime = {
      async docker(args): Promise<CommandResult> {
        commands.push(args)
        const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
        if (args[0] === 'image') return ok(JSON.stringify([image]))
        if (args[0] === 'network' && args[1] === 'inspect') return args.includes('{{.Internal}}') ? ok('true\n') : ok('172.30.0.1\n')
        if (args[0] === 'info') return ok(JSON.stringify({ Runtimes: { runsc: {} }, Driver: 'overlay2' }))
        if (args[0] === 'inspect') return ok(JSON.stringify({ 'shade-svc-price-model': { IPAddress: '172.30.0.5' }, 'bridge': { IPAddress: '10.0.0.9' } }))
        if (args[0] === 'wait') return new Promise(() => {})
        if (args[0] === 'run' && args.includes(TRIVY_IMAGE)) return ok()
        return ok()
      }
    }
    const store = new Store('')
    store.save = () => Promise.resolve()
    const manager = new ServiceManager({ runtime, store, gvisor: 'on', storageLimit: 'off', maxRestarts: 3, apiUrl: 'http://shade-api:3000' })
    const { fetchImpl, asked } = fakeFetch(url => new Response(url.pathname.startsWith('/.well-known') ? '{"records":[{"quote":1}]}' : 'pong'))
    const app = createApp({ SHADE_HOST_TOKEN: token }, manager, { logs: () => Promise.resolve([]), metrics: () => Promise.resolve([]) } as unknown as Recorder, { fetchImpl })
    const send = (path: string, method = 'GET', body?: unknown, auth = headers) => app.request(path, { method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { manager, send, asked, commands }
  }

  it('calls a running service with the token only, and takes a revoked one off the host', async () => {
    const { manager, send, asked, commands } = setup()
    await manager.register(declaration, true)
    expect((await send('/v1/services/price-model/call', 'POST', { method: 'GET', path: '/ping' })).status).toBe(409)
    await manager.start('price-model', SHADE_TOKEN)
    await new Promise(resolve => setImmediate(resolve))
    expect(manager.view('price-model').status).toBe('running')

    expect((await send('/v1/services/price-model/call', 'POST', { method: 'GET', path: '/ping' }, { 'content-type': 'application/json' } as typeof headers)).status).toBe(401)
    const answered = await send('/v1/services/price-model/call', 'POST', { method: 'GET', path: '/ping' })
    expect(answered.status).toBe(200)
    expect(await answered.json()).toEqual({ status: 200, headers: { 'content-type': 'text/plain;charset=UTF-8' }, body: base64('pong') })
    expect(asked[0]!.url.href).toBe('http://172.30.0.5:8080/ping')
    expect((await send('/v1/services/price-model/call', 'POST', { method: 'GET', path: '/.well-known/shade/personal-data/find' })).status).toBe(422)

    const found = await send('/v1/services/price-model/personal-data/find', 'POST', { email: 'Ann@Example.org' })
    expect(await found.json()).toEqual({ records: [{ quote: 1 }] })
    expect((await send('/v1/services/price-model/personal-data/export', 'POST', { email: 'ann@example.org' })).status).toBe(404)
    expect((await send('/v1/services/price-model/personal-data/find', 'POST', { name: 'Ann' })).status).toBe(422)
    expect((await send('/v1/services/nothing/call', 'POST', { method: 'GET', path: '/' })).status).toBe(404)

    expect((await send('/v1/services/price-model', 'DELETE', undefined, { authorization: '' } as typeof headers)).status).toBe(401)
    expect((await send('/v1/services/price-model', 'DELETE')).status).toBe(204)
    expect(commands.slice(-2)).toEqual([['rm', '--force', 'shade-svc-price-model'], ['network', 'rm', 'shade-svc-price-model']])
    expect((await send('/v1/services/price-model')).status).toBe(404)
    expect((await send('/v1/services/price-model', 'DELETE')).status).toBe(404)
  })
})
