import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'
import { backoffDelay } from './backoff.js'
import { ServiceDeclaration } from './declaration.js'
import type { CommandResult, ContainerRuntime, RunOptions } from './runtime.js'
import { assertConfined, runArgs, ServiceManager, TRIVY_IMAGE, type ManagerOptions } from './services.js'
import { Store } from './store.js'

const SHADE_TOKEN = `shd_${'s'.repeat(40)}`
const API_URL = 'http://shade-api:3000'
const digest = 'a'.repeat(64)
const image = `ghcr.io/acme/model@sha256:${digest}`
const declaration = ServiceDeclaration.parse({
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1.5, memoryMb: 512, diskMb: 1024, pids: 128 },
  capabilities: { network: { hosts: ['api.example.com'] } }
})

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })
const failed = (stderr: string, stdout = ''): CommandResult => ({ code: 1, stdout, stderr })

type Handler = (args: string[]) => CommandResult | Promise<CommandResult>

/** The kind of a call: `pull`, `scan`, `run`, `network create`… */
function kindOf(args: string[]): string {
  if (args[0] === 'run') return args.includes(TRIVY_IMAGE) ? 'scan' : 'run'
  if (args[0] === 'image' || args[0] === 'network') return `${args[0]} ${args[1]}`
  return args[0]!
}

/** A Docker that answers as a healthy one would, unless a test says otherwise. Containers run until `exit`. */
function fakeDocker(handlers: Record<string, Handler> = {}) {
  const calls: { args: string[], options: RunOptions | undefined }[] = []
  const waiting: ((code: number) => void)[] = []
  const runtime: ContainerRuntime = {
    async docker(args, options) {
      calls.push({ args, options })
      const kind = kindOf(args)
      const handler = handlers[kind]
      if (handler) return handler(args)
      switch (kind) {
        case 'info': return ok(JSON.stringify({ Runtimes: { runc: {}, runsc: {} }, Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'extfs']] }))
        case 'image inspect': return ok(`${JSON.stringify([image])}\n`)
        // The network is new; once made, its gateway is where the service reaches the egress.
        case 'network inspect': return args.includes('{{.Internal}}') ? failed('Error: No such network') : ok('172.30.0.1\n')
        case 'inspect': return failed('Error: No such object')
        case 'wait': return new Promise(resolve => waiting.push(code => resolve(ok(`${code}\n`))))
        default: return ok()
      }
    }
  }
  return {
    runtime,
    calls,
    kinds: () => calls.map(call => kindOf(call.args)),
    call: (kind: string) => calls.find(call => kindOf(call.args) === kind),
    /** The running container stops with `code`. */
    exit: (code: number) => waiting.shift()!(code),
    waiting: () => waiting.length
  }
}

/** A store that keeps its state in memory only. */
class MemoryStore extends Store {
  constructor() {
    super('')
  }

  override save() {
    return Promise.resolve()
  }
}

/** Lets every pending promise settle (the fake Docker answers at once). */
const flush = () => new Promise(resolve => setImmediate(resolve))

function setup(handlers: Record<string, Handler> = {}, options: Partial<ManagerOptions> = {}) {
  const docker = fakeDocker(handlers)
  const store = new MemoryStore()
  let now = Date.parse('2026-11-04T10:00:00Z')
  const manager = new ServiceManager({ runtime: docker.runtime, store, gvisor: 'on', storageLimit: 'auto', maxRestarts: 3, apiUrl: API_URL, random: () => 0, now: () => new Date(now), ...options })
  return { docker, store, manager, advance: (ms: number) => (now += ms) }
}

describe('starting a service', () => {
  it('pulls the pinned image, checks its digest, scans it, then runs it confined on its own network', async () => {
    const { docker, manager, store } = setup()
    await manager.register(declaration, true)
    const token = store.services.get('price-model')!.egressToken!
    expect((await manager.start('price-model', SHADE_TOKEN)).status).toBe('pulling')
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'running', trusted: true, isolation: 'container', restarts: 0 })
    expect(docker.kinds()).toEqual(['pull', 'image inspect', 'scan', 'network inspect', 'network create', 'network inspect', 'rm', 'info', 'run', 'wait'])
    expect(docker.call('pull')!.args).toEqual(['pull', image])
    expect(docker.call('network create')!.args).toEqual(['network', 'create', '--internal', '--label', 'shade-host.service=price-model', 'shade-svc-price-model'])

    const scan = docker.call('scan')!
    expect(scan.options?.inputFrom).toEqual(['save', image])
    expect(scan.args).not.toContain('/var/run/docker.sock')
    expect(scan.args.join(' ')).toContain('--cap-drop ALL')
    expect(scan.args.at(-1)).toContain('--severity HIGH,CRITICAL --ignore-unfixed --exit-code 1')

    expect(docker.call('run')!.args).toEqual([
      'run', '--detach', '--name', 'shade-svc-price-model', '--hostname', 'price-model',
      '--label', 'shade-host.service=price-model',
      '--network', 'shade-svc-price-model',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--read-only',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=1024m',
      '--cpus', '1.5',
      '--memory', '512m', '--memory-swap', '512m',
      '--pids-limit', '128',
      '--log-driver', 'local', '--log-opt', 'max-size=10m', '--log-opt', 'max-file=3',
      '--restart', 'no',
      // Names only: the values are in the docker command's environment, never in its arguments.
      ...['SHADE_API_URL', 'SHADE_TOKEN', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].flatMap(key => ['--env', key]),
      image
    ])
    const proxy = `http://price-model:${token}@172.30.0.1:3128`
    expect(docker.call('run')!.options?.env).toEqual({ SHADE_API_URL: API_URL, SHADE_TOKEN, HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy })
    expect(docker.calls.flatMap(call => call.args).join(' ')).not.toContain(SHADE_TOKEN)
    expect(docker.calls.flatMap(call => call.args).join(' ')).not.toContain(token)
  })

  it('keeps SHADE\'s token for restarts and never shows it, and a new start brings a new one', async () => {
    const { docker, manager, store } = setup()
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(store.services.get('price-model')!.shadeToken).toBe(SHADE_TOKEN)
    expect(JSON.stringify(manager.view('price-model'))).not.toContain(SHADE_TOKEN)
    expect(JSON.stringify(manager.list())).not.toContain(SHADE_TOKEN)
    expect(manager.view('price-model')).not.toHaveProperty('shadeToken')
    await manager.stop('price-model')
    const fresh = `shd_${'n'.repeat(40)}`
    await manager.start('price-model', fresh)
    await flush()
    expect(store.services.get('price-model')!.shadeToken).toBe(fresh)
    expect(docker.calls.filter(call => call.args[0] === 'run' && !call.args.includes(TRIVY_IMAGE)).at(-1)!.options?.env?.SHADE_TOKEN).toBe(fresh)
  })

  it('gives the API\'s address without a trailing slash', async () => {
    const { docker, manager } = setup({}, { apiUrl: 'https://api.example.org/' })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(docker.call('run')!.options?.env?.SHADE_API_URL).toBe('https://api.example.org')
  })

  it('joins the host\'s own container to the service\'s network as the egress, when it runs in one', async () => {
    const { docker, manager } = setup({ 'network connect': () => failed('Error response from daemon: endpoint with name shade-host already exists in network shade-svc-price-model') }, { hostContainer: 'shade-host', egressPort: 3200 })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model').status).toBe('running')
    expect(docker.call('network connect')!.args).toEqual(['network', 'connect', '--alias', 'shade-egress', 'shade-svc-price-model', 'shade-host'])
    expect(docker.call('run')!.options?.env?.HTTPS_PROXY).toBe(`http://price-model:${manager.egressGrant('price-model')!.token}@shade-egress:3200`)
    expect(manager.egressGrant('price-model')).toEqual({ token: expect.stringMatching(/^[a-f0-9]{48}$/), hosts: ['api.example.com'] })
    expect(manager.view('price-model')).not.toHaveProperty('egressToken')
  })

  it('refuses a service that declares hosts when its network has no way to the egress', async () => {
    const { manager } = setup({ 'network inspect': args => (args.includes('{{.Internal}}') ? ok('true\n') : ok('\n')) })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', error: expect.stringMatching(/no way to the egress proxy/) })
    expect(manager.egressGrant('price-model')).toBeUndefined()
  })

  it('runs an untrusted service under gVisor, and refuses it when Docker has no runsc', async () => {
    const { docker, manager } = setup()
    await manager.register(declaration, false)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'running', isolation: 'gvisor' })
    expect(docker.call('run')!.args.join(' ')).toContain('--runtime runsc')

    const missing = setup({ info: () => ok(JSON.stringify({ Runtimes: { runc: {} }, Driver: 'overlay2' })) })
    await missing.manager.register(declaration, false)
    await missing.manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(missing.manager.view('price-model')).toMatchObject({ status: 'failed', desired: 'stopped', error: expect.stringMatching(/no runsc runtime/) })
    expect(missing.docker.kinds()).toEqual(['info'])
  })

  it('runs an untrusted service in a plain container when gVisor is switched off', async () => {
    const { docker, manager } = setup({}, { gvisor: 'off' })
    await manager.register(declaration, false)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'running', isolation: 'container' })
    expect(docker.call('run')!.args).not.toContain('--runtime')
  })

  it('limits the disk where the storage driver allows it', async () => {
    const xfs = setup({ info: () => ok(JSON.stringify({ Runtimes: {}, Driver: 'overlay2', DriverStatus: [['Backing Filesystem', 'xfs']] })) })
    await xfs.manager.register(declaration, true)
    await xfs.manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(xfs.docker.call('run')!.args.join(' ')).toContain('--storage-opt size=1024m')

    const off = setup({}, { storageLimit: 'off' })
    await off.manager.register(declaration, true)
    await off.manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(off.docker.call('run')!.args).not.toContain('--storage-opt')
    expect(off.docker.kinds()).not.toContain('info')
  })

  it('refuses an image whose digest is not the approved one', async () => {
    const { docker, manager } = setup({ 'image inspect': () => ok(JSON.stringify([`ghcr.io/acme/model@sha256:${'b'.repeat(64)}`])) })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', error: `The pulled image does not have the approved digest sha256:${digest}` })
    expect(docker.kinds()).not.toContain('scan')
  })

  it('refuses an image the pull cannot get', async () => {
    const { manager } = setup({ pull: () => failed('Error response from daemon: manifest unknown') })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', error: 'The image could not be pulled: Error response from daemon: manifest unknown' })
  })

  it('refuses the start when the scan finds a high or critical vulnerability with a fix, with the findings', async () => {
    const report = { Results: [{ Target: 'debian', Vulnerabilities: [{ VulnerabilityID: 'CVE-2026-0001', PkgName: 'openssl', InstalledVersion: '3.0.1', FixedVersion: '3.0.2', Severity: 'CRITICAL', Title: 'A flaw' }] }] }
    const { docker, manager } = setup({ scan: () => failed('', JSON.stringify(report)) })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({
      status: 'failed',
      desired: 'stopped',
      error: 'The image scan found 1 high or critical vulnerability with a fix',
      findings: [{ id: 'CVE-2026-0001', severity: 'CRITICAL', package: 'openssl', installed: '3.0.1', fixed: '3.0.2', title: 'A flaw' }]
    })
    expect(docker.kinds()).not.toContain('run')
  })

  it('refuses the start when the scan does not finish', async () => {
    const { docker, manager } = setup({ scan: () => failed('FATAL: database download failed') })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', error: 'The image scan did not finish: FATAL: database download failed' })
    expect(docker.kinds()).not.toContain('run')
  })

  it('refuses a network of its name that is not internal', async () => {
    const { manager } = setup({ 'network inspect': () => ok('false\n') })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', error: 'The network shade-svc-price-model exists and is not internal: remove it' })
  })

  it('refuses a second start and a new registration while it runs', async () => {
    const { manager } = setup()
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    await expect(manager.start('price-model', SHADE_TOKEN)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(manager.register(declaration, true)).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(manager.start('nothing', SHADE_TOKEN)).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})

describe('the confinement check', () => {
  it('never lets a service have privileges, the socket, mounts, published ports or another network', () => {
    const args = runArgs(declaration, { gvisor: false, storageLimit: false })
    expect(() => assertConfined(args)).not.toThrow()
    const withExtra = (...extra: string[]) => () => assertConfined([...args.slice(0, -1), ...extra, image])
    expect(withExtra('--privileged')).toThrow('--privileged')
    expect(withExtra('--cap-add', 'NET_ADMIN')).toThrow('--cap-add')
    expect(withExtra('--volume', '/var/run/docker.sock:/var/run/docker.sock')).toThrow()
    expect(withExtra('--mount', 'type=bind,src=/,dst=/host')).toThrow('--mount')
    expect(withExtra('--publish', '8080:8080')).toThrow('--publish')
    expect(withExtra('--pid=host')).toThrow('--pid')
    expect(withExtra('--security-opt', 'seccomp=unconfined')).toThrow('seccomp=unconfined')
    expect(withExtra('--runtime', 'runc')).toThrow('--runtime runc')
    expect(withExtra('--security-opt=seccomp=unconfined')).toThrow('--security-opt')
    expect(withExtra('--runtime=runc')).toThrow('--runtime')
    expect(withExtra('-v/:/host')).toThrow('-v')
    expect(withExtra('-p8080:8080')).toThrow('-p')
    expect(withExtra('--volumes-from', 'other')).toThrow('--volumes-from')
    expect(withExtra('--network', 'shade-svc-other')).toThrow('its own network')
    expect(withExtra('--cap-add=SYS_ADMIN')).toThrow('--cap-add')
    expect(() => assertConfined(args.map(arg => (arg === 'shade-svc-price-model' ? 'host' : arg)))).toThrow('its own network')
  })
})

describe('restarts', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts a stopped container again after 1 s, 2 s, 4 s, and marks it failed after too many', async () => {
    const { docker, manager } = setup()
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    const starts = () => docker.kinds().filter(kind => kind === 'start').length

    docker.exit(1)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'restarting', restarts: 1, lastExitCode: 1 })
    await vi.advanceTimersByTimeAsync(999)
    expect(starts()).toBe(0)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(starts()).toBe(1)
    expect(docker.call('start')!.args).toEqual(['start', 'shade-svc-price-model'])
    expect(manager.view('price-model').status).toBe('running')

    docker.exit(1)
    await flush()
    await vi.advanceTimersByTimeAsync(1999)
    expect(starts()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(starts()).toBe(2)

    docker.exit(1)
    await flush()
    await vi.advanceTimersByTimeAsync(4000)
    await flush()
    expect(starts()).toBe(3)

    docker.exit(137)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'failed', desired: 'stopped', error: 'It stopped 4 times in a row, last with exit code 137' })
    await vi.advanceTimersByTimeAsync(600_000)
    expect(starts()).toBe(3)
  })

  it('counts again from one after a steady run', async () => {
    const { docker, manager, advance } = setup()
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    docker.exit(1)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    advance(10 * 60_000)
    docker.exit(1)
    await flush()
    expect(manager.view('price-model')).toMatchObject({ status: 'restarting', restarts: 1 })
  })

  it('a stop during the backoff stops it for good', async () => {
    const { docker, manager } = setup()
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    docker.exit(1)
    await flush()
    expect((await manager.stop('price-model')).status).toBe('stopped')
    await vi.advanceTimersByTimeAsync(600_000)
    await flush()
    expect(docker.kinds()).not.toContain('start')
    expect(docker.call('stop')!.args).toEqual(['stop', '--time', '10', 'shade-svc-price-model'])
    expect(manager.view('price-model')).toMatchObject({ status: 'stopped', desired: 'stopped' })
  })

  it('backs off as SHADE does: 1 s doubling to 5 min, plus up to a fifth', () => {
    expect([1, 2, 3, 9, 10, 40].map(attempt => backoffDelay(attempt, () => 0))).toEqual([1000, 2000, 4000, 256_000, 300_000, 300_000])
    expect(backoffDelay(1, () => 0.999_999)).toBe(1200)
  })
})

describe('stopping, logs and a restart of the host', () => {
  it('stops a running service and keeps its container for its logs', async () => {
    const { docker, manager } = setup({ logs: () => ({ code: 0, stdout: '2026-11-04T10:00:02Z b\n2026-11-04T10:00:00Z a\n', stderr: '2026-11-04T10:00:01Z oops\n' }) })
    await manager.register(declaration, true)
    await manager.start('price-model', SHADE_TOKEN)
    await flush()
    await manager.stop('price-model')
    docker.exit(0)
    await flush()
    expect(manager.view('price-model').status).toBe('stopped')
    expect(docker.kinds()).not.toContain('start')
    expect(await manager.logs('price-model', 2)).toEqual(['2026-11-04T10:00:01Z oops', '2026-11-04T10:00:02Z b'])
    expect(docker.call('logs')!.args).toEqual(['logs', '--timestamps', '--tail', '2', 'shade-svc-price-model'])
  })

  it('follows what still runs and starts again what should run', async () => {
    const { docker, store, manager } = setup({ inspect: args => ok(args.at(-1) === 'shade-svc-still' ? 'true\n' : 'false\n') })
    const still = ServiceDeclaration.parse({ ...declaration, name: 'still' })
    const gone = ServiceDeclaration.parse({ ...declaration, name: 'gone' })
    store.services.set('still', { declaration: still, trusted: true, approvedAt: '', desired: 'running', status: 'running', restarts: 0 })
    store.services.set('gone', { declaration: gone, trusted: true, approvedAt: '', desired: 'running', status: 'running', restarts: 0, shadeToken: SHADE_TOKEN })
    store.services.set('idle', { declaration: ServiceDeclaration.parse({ ...declaration, name: 'idle' }), trusted: true, approvedAt: '', desired: 'stopped', status: 'scanning', restarts: 0 })
    await manager.resume()
    await flush()
    expect(manager.view('still').status).toBe('running')
    expect(manager.view('gone').status).toBe('running')
    // Started again with the token it kept.
    expect(docker.calls.find(call => call.args[0] === 'run' && call.args.includes('shade-svc-gone'))!.options?.env?.SHADE_TOKEN).toBe(SHADE_TOKEN)
    expect(manager.view('idle').status).toBe('stopped')
    expect(docker.calls.filter(call => call.args[0] === 'pull').map(call => call.args)).toEqual([['pull', image]])
    expect(docker.waiting()).toBe(2)
  })
})

describe('the host\'s state', () => {
  it('is kept in a JSON file and read back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shade-host-'))
    const store = await Store.open(dir)
    const manager = new ServiceManager({ runtime: fakeDocker().runtime, store, gvisor: 'on', storageLimit: 'auto', maxRestarts: 3, apiUrl: API_URL })
    await manager.register(declaration, false)
    const again = await Store.open(dir)
    expect(again.services.get('price-model')).toMatchObject({ trusted: false, desired: 'stopped', status: 'stopped', declaration: { image } })
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))).toHaveProperty('services.price-model')
    // Only the host's user reads it: it holds the services' tokens.
    if (process.platform !== 'win32') {
      expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600)
    }
  })
})

describe('the services API', () => {
  const token = 't'.repeat(40)
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` }

  it('registers an approved declaration, starts it, shows it and its logs, and stops it', async () => {
    const { manager } = setup({ logs: () => ok('2026-11-04T10:00:00Z ready\n') })
    const app = createApp({ SHADE_HOST_TOKEN: token }, manager)
    const send = (path: string, method = 'GET', body?: unknown) => app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

    expect((await app.request('/v1/services', { method: 'POST', body: '{}' })).status).toBe(401)
    expect((await send('/v1/services', 'POST', { declaration: { ...declaration, image: 'acme:latest' }, trusted: true })).status).toBe(422)
    expect((await send('/v1/services', 'POST', { declaration, trusted: 'yes' })).status).toBe(422)
    const registered = await send('/v1/services', 'POST', { declaration, trusted: false })
    expect(registered.status).toBe(201)
    expect(await registered.json()).toMatchObject({ service: { name: 'price-model', status: 'stopped', trusted: false, isolation: 'gvisor' } })

    expect((await send('/v1/services/price-model/start', 'POST')).status).toBe(422)
    expect((await send('/v1/services/price-model/start', 'POST', { token: 'short' })).status).toBe(422)
    expect((await send('/v1/services/price-model/start', 'POST', { token: `${SHADE_TOKEN} x` })).status).toBe(422)
    const started = await send('/v1/services/price-model/start', 'POST', { token: SHADE_TOKEN })
    expect(started.status).toBe(202)
    expect(await started.clone().text()).not.toContain(SHADE_TOKEN)
    expect(await started.json()).toMatchObject({ service: { status: 'pulling' } })
    await flush()
    expect(await (await send('/v1/services/price-model')).json()).toMatchObject({ service: { status: 'running' } })
    expect((await send('/v1/services/price-model/start', 'POST', { token: SHADE_TOKEN })).status).toBe(409)
    expect(await (await send('/v1/services')).text()).not.toContain(SHADE_TOKEN)
    expect(await (await send('/v1/services')).json()).toMatchObject({ services: [{ name: 'price-model' }] })
    expect(await (await send('/v1/services/price-model/logs?lines=10')).json()).toEqual({ lines: ['2026-11-04T10:00:00Z ready'] })

    expect(await (await send('/v1/services/price-model/stop', 'POST')).json()).toMatchObject({ service: { status: 'stopped' } })
    expect((await send('/v1/services/nothing')).status).toBe(404)
    expect((await send('/v1/services/nothing/start', 'POST', { token: SHADE_TOKEN })).status).toBe(404)
  })
})
