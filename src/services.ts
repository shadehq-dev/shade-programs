import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import { backoffDelay, BACKOFF_MAX_MS } from './backoff.js'
import type { ServiceDeclaration } from './declaration.js'
import type { ContainerRuntime } from './runtime.js'
import type { Finding, ServiceRecord, Store } from './store.js'

/*
 * Running services (decision 0024 points 6 and 7; plan step H3). Starting one:
 * 1. pull its image by digest, and check that what Docker holds has that digest;
 * 2. scan it with Trivy, run as a container that gets the image on its input (never the Docker socket): a high or
 *    critical finding with a fix refuses the start, with the findings;
 * 3. run it with every capability dropped, no new privileges, a read-only root with a small /tmp, the declared limits
 *    and a network of its own with no way out; an untrusted one under gVisor (`runsc`).
 * When it stops on its own it is started again after a backoff (1 s doubling to 5 min, with jitter), and after too
 * many restarts in a row it is marked failed.
 * Its only way out is the host's egress proxy (step H4, egress.ts): the host joins the service's network as
 * `shade-egress`, and the service gets HTTPS_PROXY with its name and a token of its own.
 * It reaches its SHADE instance's API (step H6) with `SHADE_API_URL` and `SHADE_TOKEN`: the token SHADE issues on every
 * start (`start(name, token)`), kept in the host's state so a restart keeps using it. Secrets never go on a `docker`
 * command line: the container gets `--env NAME` without a value, and the value is in the `docker` command's own
 * environment, so neither the process list nor the host's logs show it.
 */

/** The scanner, pinned by digest: the same Trivy as the host's own CI. */
export const TRIVY_IMAGE = 'aquasec/trivy:0.65.0@sha256:a22415a38938a56c379387a8163fcb0ce38b10ace73e593475d3658d578b2436'
/** Trivy's database, kept between scans. */
export const TRIVY_CACHE_VOLUME = 'shade-host-trivy-cache'
/** The host's name on each service's network, where the egress proxy listens. */
export const EGRESS_ALIAS = 'shade-egress'
/** The label on everything the host creates for a service. */
export const SERVICE_LABEL = 'shade-host.service'

const PULL_TIMEOUT_MS = 30 * 60_000
const SCAN_TIMEOUT_MS = 20 * 60_000
const COMMAND_TIMEOUT_MS = 60_000

/** A service's container and network share one name. */
export const containerName = (service: string) => `shade-svc-${service}`
export const networkName = (service: string) => `shade-svc-${service}`

/** A refusal the API answers with a status. */
export class HostError extends Error {
  override name = 'HostError'
  constructor(readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION' | 'BAD_GATEWAY' | 'TIMEOUT', message: string) {
    super(message)
  }
}

export interface ManagerOptions {
  runtime: ContainerRuntime
  store: Store
  /** `on`: untrusted services run under gVisor and never start without it. `off`: in plain containers (development). */
  gvisor: 'on' | 'off'
  /** `auto`: a storage limit where Docker's storage driver allows one; `on`: always; `off`: never. */
  storageLimit: 'auto' | 'on' | 'off'
  /** Restarts in a row before a service is marked failed. */
  maxRestarts: number
  /** The SHADE instance's API as the services reach it (`SHADE_API_URL`), given to each service. */
  apiUrl: string
  /** The egress proxy's port. */
  egressPort?: number
  /** The host's own container, joined to each service's network for the egress. Unset: the network's gateway. */
  hostContainer?: string | undefined
  /** Where the host's own lines about a service go; it also copies the log before the container is replaced. */
  recorder?: { note: (service: string, text: string) => Promise<void>, collect: (service: string) => Promise<void> }
  random?: () => number
  now?: () => Date
}

/** What Docker says about itself, read once. */
interface DockerInfo {
  runtimes: string[]
  driver: string
  backingFilesystem: string | undefined
}

/** What the host knows of a service in this process only. */
interface Live {
  /** Raised by every start and stop: work of an older generation stops where it is. */
  generation: number
  /** The container's address on its own network, for the run that started at `startedAt` (step H5). */
  address?: { startedAt: string, ip: string }
  timer?: ReturnType<typeof setTimeout>
  /** Ends the backoff's wait early (a stop). */
  wake?: () => void
  /** The current start's work, for tests and for a clean shutdown. */
  work?: Promise<void>
}

/** A service as the API shows it. */
export function serviceView(record: ServiceRecord, gvisor: 'on' | 'off') {
  return {
    name: record.declaration.name,
    image: record.declaration.image,
    trusted: record.trusted,
    isolation: !record.trusted && gvisor === 'on' ? 'gvisor' as const : 'container' as const,
    desired: record.desired,
    status: record.status,
    restarts: record.restarts,
    ...(record.error ? { error: record.error } : {}),
    ...(record.findings ? { findings: record.findings } : {}),
    ...(record.startedAt ? { startedAt: record.startedAt } : {}),
    ...(record.lastExitCode !== undefined ? { lastExitCode: record.lastExitCode } : {}),
    approvedAt: record.approvedAt
  }
}

/**
 * The arguments of `docker run` for a service: confined as decision 0024 point 6 says. Exported for the tests, which
 * check every flag.
 */
export function runArgs(declaration: ServiceDeclaration, options: { gvisor: boolean, storageLimit: boolean, env?: readonly string[], network?: string }): string[] {
  const { name, limits } = declaration
  const args = [
    'run', '--detach',
    '--name', containerName(name),
    '--hostname', name,
    '--label', `${SERVICE_LABEL}=${name}`,
    '--network', options.network ?? networkName(name),
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${limits.diskMb}m`,
    '--cpus', String(limits.cpus),
    '--memory', `${limits.memoryMb}m`,
    '--memory-swap', `${limits.memoryMb}m`,
    '--pids-limit', String(limits.pids),
    '--log-driver', 'local',
    '--log-opt', 'max-size=10m',
    '--log-opt', 'max-file=3',
    '--restart', 'no'
  ]
  if (options.storageLimit) args.push('--storage-opt', `size=${limits.diskMb}m`)
  if (options.gvisor) args.push('--runtime', 'runsc')
  // Names only: Docker takes each value from the `docker` command's environment, never from its arguments.
  for (const key of options.env ?? []) args.push('--env', key)
  args.push(declaration.image)
  assertConfined(args)
  return args
}

/** The proxy settings a service gets: its name and token, to the host's egress. Most HTTP clients read these. */
export function proxyEnv(name: string, token: string, address: string): Record<string, string> {
  const url = `http://${name}:${token}@${address}`
  return { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url }
}

/** Flags no service ever gets, in any spelling: a last check on the arguments, whatever built them. */
const FORBIDDEN = new Set(['--privileged', '--cap-add', '--pid', '--ipc', '--uts', '--userns', '--cgroupns', '--cgroup-parent', '--device', '--device-cgroup-rule', '--gpus', '--volume', '-v', '--volumes-from', '--mount', '--publish', '-p', '--publish-all', '-P', '--net', '--network-alias', '--link', '--add-host', '--sysctl', '--oom-kill-disable', '--security-opt=', '--runtime='])

/**
 * Refuses arguments that would loosen a service's confinement. Every flag before the image is read in both spellings,
 * `--flag value` and `--flag=value`, and a short flag with its value attached (`-v/host:/x`) counts as that flag.
 */
export function assertConfined(args: string[]): void {
  const image = args.findIndex((arg, index) => index > 0 && !arg.startsWith('-') && !args[index - 1]!.startsWith('-'))
  const flags = image === -1 ? args : args.slice(0, image)
  let network: string | undefined
  flags.forEach((arg, index) => {
    if (arg.includes('docker.sock')) throw new Error('A service never gets the Docker socket')
    if (!arg.startsWith('-')) return
    const [flag, attached] = arg.startsWith('--') ? arg.split(/=(.*)/s) as [string, string | undefined] : [arg.slice(0, 2), arg.length > 2 ? arg.slice(2) : undefined]
    const value = attached ?? flags[index + 1] ?? ''
    if (FORBIDDEN.has(flag) || (attached !== undefined && FORBIDDEN.has(`${flag}=`))) throw new Error(`A service never runs with ${flag}`)
    if (flag === '--security-opt' && value !== 'no-new-privileges') throw new Error(`A service never runs with --security-opt ${value}`)
    if (flag === '--runtime' && value !== 'runsc') throw new Error(`A service never runs with --runtime ${value}`)
    if (flag === '--network') {
      if (network !== undefined || !value.startsWith('shade-svc-')) throw new Error('A service runs on its own network only')
      network = value
    }
  })
  if (network === undefined) throw new Error('A service runs on its own network only')
}

/** The findings of Trivy's JSON report. */
export function parseFindings(report: string): Finding[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(report)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const results = (parsed as { Results?: unknown }).Results
  const findings: Finding[] = []
  for (const result of Array.isArray(results) ? results : []) {
    for (const found of (result as { Vulnerabilities?: unknown[] }).Vulnerabilities ?? []) {
      const one = found as Record<string, unknown>
      findings.push({
        id: String(one.VulnerabilityID ?? ''),
        severity: String(one.Severity ?? ''),
        package: String(one.PkgName ?? ''),
        installed: String(one.InstalledVersion ?? ''),
        fixed: String(one.FixedVersion ?? ''),
        ...(typeof one.Title === 'string' ? { title: one.Title } : {})
      })
    }
  }
  return findings
}

/** The last line Docker wrote, for an error message. */
const lastLine = (text: string) => text.trim().split('\n').at(-1)?.trim() || 'no message'

export class ServiceManager {
  private readonly live = new Map<string, Live>()
  private info: Promise<DockerInfo> | undefined
  private readonly random: () => number
  private readonly now: () => Date

  constructor(private readonly options: ManagerOptions) {
    this.random = options.random ?? Math.random
    this.now = options.now ?? (() => new Date())
  }

  private get runtime() {
    return this.options.runtime
  }

  private liveOf(name: string): Live {
    let live = this.live.get(name)
    if (!live) {
      live = { generation: 0 }
      this.live.set(name, live)
    }
    return live
  }

  private recordOf(name: string): ServiceRecord {
    const record = this.options.store.services.get(name)
    if (!record) throw new HostError('NOT_FOUND', `No service is registered as ${name}`)
    return record
  }

  /** A service as the API shows it. */
  view(name: string) {
    return serviceView(this.recordOf(name), this.options.gvisor)
  }

  /** A registered service's approved declaration (step H5: what a call may reach). */
  declarationOf(name: string): ServiceDeclaration {
    return this.recordOf(name).declaration
  }

  list() {
    return [...this.options.store.services.values()].map(record => serviceView(record, this.options.gvisor))
  }

  /** The work of the service's current start, if any (tests wait on it). */
  settled(name: string): Promise<void> {
    return this.live.get(name)?.work ?? Promise.resolve()
  }

  /** A line of the host's own in the service's log; a failure to write it never stops the work. */
  private note(name: string, text: string): Promise<void> {
    return this.options.recorder?.note(name, text).catch(() => {}) ?? Promise.resolve()
  }

  /** What the egress proxy lets a service do: only while it runs, with its token and declared hosts. */
  egressGrant(name: string): { token: string, hosts: readonly string[] } | undefined {
    const record = this.options.store.services.get(name)
    if (!record?.egressToken || !['running', 'restarting'].includes(record.status)) return undefined
    return { token: record.egressToken, hosts: record.declaration.capabilities.network?.hosts ?? [] }
  }

  private async update(record: ServiceRecord, change: Partial<ServiceRecord>): Promise<void> {
    Object.assign(record, change)
    for (const key of Object.keys(change) as (keyof ServiceRecord)[]) {
      if (change[key] === undefined) delete record[key]
    }
    await this.options.store.save()
  }

  /**
   * Registers an approved declaration (SHADE's admin approved it: decision 0024 point 4). A stopped or failed service
   * takes the new declaration; one that runs or is starting must be stopped first.
   */
  async register(declaration: ServiceDeclaration, trusted: boolean) {
    const existing = this.options.store.services.get(declaration.name)
    if (existing && !['stopped', 'failed'].includes(existing.status)) throw new HostError('CONFLICT', `${declaration.name} is ${existing.status}: stop it before registering it again`)
    const record: ServiceRecord = { declaration, trusted, approvedAt: this.now().toISOString(), desired: 'stopped', status: 'stopped', restarts: 0, egressToken: randomBytes(24).toString('hex') }
    this.options.store.services.set(declaration.name, record)
    await this.options.store.save()
    return serviceView(record, this.options.gvisor)
  }

  /** Starts a service: the answer comes at once, the pull, scan and run go on (follow them with `view`). */
  async start(name: string, shadeToken: string) {
    const record = this.recordOf(name)
    if (['pulling', 'scanning', 'running', 'restarting'].includes(record.status)) throw new HostError('CONFLICT', `${name} is already ${record.status}`)
    const live = this.liveOf(name)
    const generation = ++live.generation
    await this.update(record, { desired: 'running', status: 'pulling', error: undefined, findings: undefined, restarts: 0, lastExitCode: undefined, shadeToken })
    live.work = this.launch(record, generation).catch(error => this.fail(record, generation, `The start stopped: ${(error as Error).message}`))
    return serviceView(record, this.options.gvisor)
  }

  /** Stops a service and keeps its container, so its logs stay readable. */
  async stop(name: string) {
    const record = this.recordOf(name)
    const live = this.liveOf(name)
    this.cancel(live)
    await this.update(record, { desired: 'stopped', status: 'stopped', error: undefined })
    await this.runtime.docker(['stop', '--time', '10', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    await this.note(name, 'stopped')
    return serviceView(record, this.options.gvisor)
  }

  /**
   * Takes a service off the host (SHADE revoked it): stops it, removes its container and its network, and forgets it.
   * Its kept logs and metrics stay until SHADE_HOST_KEEP_DAYS removes them.
   */
  async remove(name: string): Promise<void> {
    this.recordOf(name)
    const live = this.liveOf(name)
    this.cancel(live)
    await this.options.recorder?.collect(name).catch(() => {})
    await this.runtime.docker(['rm', '--force', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (this.options.hostContainer) await this.runtime.docker(['network', 'disconnect', '--force', networkName(name), this.options.hostContainer], { timeoutMs: COMMAND_TIMEOUT_MS })
    await this.runtime.docker(['network', 'rm', networkName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    this.live.delete(name)
    this.options.store.services.delete(name)
    await this.options.store.save()
    await this.note(name, 'removed: SHADE revoked it')
  }

  /**
   * Where the host reaches a running service (step H5): its container's address on its own network, as Docker gives
   * it, never a name another container could answer to. CONFLICT unless it runs; read again after every (re)start.
   */
  async address(name: string): Promise<string> {
    const record = this.recordOf(name)
    if (record.status !== 'running' || !record.startedAt) throw new HostError('CONFLICT', `${name} is ${record.status}, not running`)
    const live = this.liveOf(name)
    if (live.address?.startedAt === record.startedAt) return live.address.ip
    const network = networkName(name)
    const found = await this.runtime.docker(['inspect', '--format', '{{json .NetworkSettings.Networks}}', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    let networks: Record<string, { IPAddress?: unknown }> = {}
    try {
      networks = JSON.parse(found.stdout) as typeof networks
    } catch {}
    const ip = found.code === 0 ? networks?.[network]?.IPAddress : undefined
    if (typeof ip !== 'string' || !isIP(ip)) throw new HostError('BAD_GATEWAY', `${name} has no address on its network ${network}`)
    live.address = { startedAt: record.startedAt, ip }
    return ip
  }

  /** A line of the host's own in the service's log, for the calls it forwards (step H5). */
  noteCall(name: string, text: string): Promise<void> {
    return this.note(name, text)
  }

  /** The last `lines` lines it wrote, both streams, oldest first. */
  async logs(name: string, lines: number): Promise<string[]> {
    this.recordOf(name)
    const result = await this.runtime.docker(['logs', '--timestamps', '--tail', String(lines), containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (result.code !== 0) return []
    const all = [...result.stdout.split('\n'), ...result.stderr.split('\n')].filter(line => line.trim() !== '')
    return all.sort().slice(-lines)
  }

  /** After the host itself starts: follows what still runs and starts again what should run. */
  async resume(): Promise<void> {
    for (const record of this.options.store.services.values()) {
      if (record.desired !== 'running') {
        if (record.status !== 'failed' && record.status !== 'stopped') await this.update(record, { status: 'stopped' })
        continue
      }
      const name = record.declaration.name
      const state = await this.runtime.docker(['inspect', '--format', '{{.State.Running}}', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
      const live = this.liveOf(name)
      const generation = ++live.generation
      if (state.code === 0 && state.stdout.trim() === 'true') {
        await this.update(record, { status: 'running' })
        live.work = this.watch(record, generation)
      } else {
        await this.update(record, { status: 'pulling', error: undefined, findings: undefined })
        live.work = this.launch(record, generation).catch(error => this.fail(record, generation, `The start stopped: ${(error as Error).message}`))
      }
    }
  }

  /** Stops the host's own timers (the containers go on). */
  close(): void {
    for (const live of this.live.values()) this.cancel(live)
  }

  /** Makes the service's current work stale and ends its backoff's wait. */
  private cancel(live: Live): void {
    live.generation++
    if (live.timer) clearTimeout(live.timer)
    live.wake?.()
    delete live.timer
    delete live.wake
  }

  private stale(name: string, generation: number): boolean {
    return this.liveOf(name).generation !== generation
  }

  private async fail(record: ServiceRecord, generation: number, error: string, findings?: Finding[]): Promise<void> {
    if (this.stale(record.declaration.name, generation)) return
    await this.update(record, { desired: 'stopped', status: 'failed', error, ...(findings ? { findings } : {}) })
    await this.note(record.declaration.name, `failed: ${error}`)
  }

  private dockerInfo(): Promise<DockerInfo> {
    this.info ??= this.runtime.docker(['info', '--format', '{{json .}}'], { timeoutMs: COMMAND_TIMEOUT_MS }).then((result) => {
      if (result.code !== 0) {
        this.info = undefined
        throw new Error(`Docker did not answer: ${lastLine(result.stderr)}`)
      }
      const info = JSON.parse(result.stdout) as { Runtimes?: Record<string, unknown>, Driver?: string, DriverStatus?: [string, string][] }
      return {
        runtimes: Object.keys(info.Runtimes ?? {}),
        driver: info.Driver ?? '',
        backingFilesystem: info.DriverStatus?.find(([key]) => key === 'Backing Filesystem')?.[1]
      }
    })
    return this.info
  }

  /** Whether `--storage-opt size=` works with this Docker's storage driver. */
  private async storageLimit(): Promise<boolean> {
    if (this.options.storageLimit !== 'auto') return this.options.storageLimit === 'on'
    const info = await this.dockerInfo()
    return ['btrfs', 'zfs', 'devicemapper'].includes(info.driver) || (info.driver === 'overlay2' && info.backingFilesystem === 'xfs')
  }

  /** Pull, check, scan, run. Each step checks that no stop or newer start came in between. */
  private async launch(record: ServiceRecord, generation: number): Promise<void> {
    const { name, image } = record.declaration
    const gvisor = !record.trusted && this.options.gvisor === 'on'
    if (gvisor && !(await this.dockerInfo()).runtimes.includes('runsc')) {
      return this.fail(record, generation, 'An untrusted service runs under gVisor, and Docker has no runsc runtime: install gVisor, or approve the service as trusted')
    }

    const pulled = await this.runtime.docker(['pull', image], { timeoutMs: PULL_TIMEOUT_MS })
    if (this.stale(name, generation)) return
    if (pulled.code !== 0) return this.fail(record, generation, `The image could not be pulled: ${lastLine(pulled.stderr)}`)
    const digests = await this.runtime.docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', image], { timeoutMs: COMMAND_TIMEOUT_MS })
    const expected = image.slice(image.indexOf('@'))
    let held: string[] = []
    try {
      held = JSON.parse(digests.stdout) as string[]
    } catch {}
    if (digests.code !== 0 || !Array.isArray(held) || !held.some(digest => digest.endsWith(expected))) {
      return this.fail(record, generation, `The pulled image does not have the approved digest ${expected.slice(1)}`)
    }

    await this.update(record, { status: 'scanning' })
    const scan = await this.runtime.docker([
      'run', '--rm', '--interactive',
      '--label', `shade-host.scan=${name}`,
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--volume', `${TRIVY_CACHE_VOLUME}:/root/.cache/trivy`,
      '--entrypoint', 'sh',
      TRIVY_IMAGE,
      '-c',
      // A fixed script: the image comes on the input, never through the Docker socket.
      'cat > /tmp/image.tar && exec trivy image --input /tmp/image.tar --disable-telemetry --skip-version-check --quiet --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --format json'
    ], { timeoutMs: SCAN_TIMEOUT_MS, inputFrom: ['save', image] })
    if (this.stale(name, generation)) return
    if (scan.code !== 0) {
      const findings = parseFindings(scan.stdout)
      if (findings?.length) return this.fail(record, generation, `The image scan found ${findings.length} high or critical ${findings.length === 1 ? 'vulnerability' : 'vulnerabilities'} with a fix`, findings)
      return this.fail(record, generation, `The image scan did not finish: ${lastLine(scan.stderr)}`)
    }

    const network = await this.ensureNetwork(name)
    if (network) return this.fail(record, generation, network)
    const proxy = await this.egressAddress(name)
    if (!proxy.ok) return this.fail(record, generation, proxy.error)
    record.egressToken ??= randomBytes(24).toString('hex')
    if (!record.shadeToken) return this.fail(record, generation, 'It has no token for SHADE: start it from the Services screen in SHADE')
    const env: Record<string, string> = {
      SHADE_API_URL: this.options.apiUrl.replace(/\/+$/, ''),
      SHADE_TOKEN: record.shadeToken,
      ...(proxy.host ? proxyEnv(name, record.egressToken, `${proxy.host}:${this.options.egressPort ?? 3128}`) : {})
    }
    // What the old container wrote is kept before it goes.
    await this.options.recorder?.collect(name).catch(() => {})
    await this.runtime.docker(['rm', '--force', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (this.stale(name, generation)) return
    const run = await this.runtime.docker(runArgs(record.declaration, { gvisor, storageLimit: await this.storageLimit(), env: Object.keys(env) }), { timeoutMs: COMMAND_TIMEOUT_MS, env })
    if (this.stale(name, generation)) {
      // A stop came while it started: it does not run.
      await this.runtime.docker(['stop', '--time', '10', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
      return
    }
    if (run.code !== 0) return this.fail(record, generation, `Docker did not start it: ${lastLine(run.stderr)}`)
    await this.update(record, { status: 'running', startedAt: this.now().toISOString() })
    await this.note(name, `started ${image}${gvisor ? ' under gVisor' : ''}`)
    return this.watch(record, generation)
  }

  /**
   * Where the service reaches the egress proxy: the host's own container joined to its network as `shade-egress`, or,
   * when the host does not run in a container, the network's gateway. A service that declares hosts and cannot reach
   * the proxy does not start.
   */
  private async egressAddress(name: string): Promise<{ ok: true, host?: string } | { ok: false, error: string }> {
    const network = networkName(name)
    const hosts = this.recordOf(name).declaration.capabilities.network?.hosts ?? []
    if (this.options.hostContainer) {
      const joined = await this.runtime.docker(['network', 'connect', '--alias', EGRESS_ALIAS, network, this.options.hostContainer], { timeoutMs: COMMAND_TIMEOUT_MS })
      if (joined.code !== 0 && !/already exists|already attached/i.test(joined.stderr)) return { ok: false, error: `The host could not join the service's network: ${lastLine(joined.stderr)}` }
      return { ok: true, host: EGRESS_ALIAS }
    }
    const gateway = await this.runtime.docker(['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}', network], { timeoutMs: COMMAND_TIMEOUT_MS })
    const address = gateway.code === 0 ? gateway.stdout.trim() : ''
    if (address) return { ok: true, host: address.includes(':') ? `[${address}]` : address }
    return hosts.length ? { ok: false, error: 'The service declares hosts, and its network has no way to the egress proxy: set SHADE_HOST_CONTAINER' } : { ok: true }
  }

  /** The service's own network, internal (no way out), made once. An error message when it cannot be used. */
  private async ensureNetwork(name: string): Promise<string | undefined> {
    const network = networkName(name)
    const found = await this.runtime.docker(['network', 'inspect', '--format', '{{.Internal}}', network], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (found.code === 0) return found.stdout.trim() === 'true' ? undefined : `The network ${network} exists and is not internal: remove it`
    const made = await this.runtime.docker(['network', 'create', '--internal', '--label', `${SERVICE_LABEL}=${name}`, network], { timeoutMs: COMMAND_TIMEOUT_MS })
    return made.code === 0 ? undefined : `Its network could not be made: ${lastLine(made.stderr)}`
  }

  /** Waits for the container to stop, then starts it again after the backoff, or marks it failed. */
  private async watch(record: ServiceRecord, generation: number): Promise<void> {
    const name = record.declaration.name
    const waited = await this.runtime.docker(['wait', containerName(name)])
    if (this.stale(name, generation) || record.desired !== 'running') return
    const exitCode = waited.code === 0 && /^-?\d+$/.test(waited.stdout.trim()) ? Number(waited.stdout.trim()) : undefined
    // A run longer than the longest wait was steady: the count starts again.
    const ranFor = record.startedAt ? this.now().getTime() - Date.parse(record.startedAt) : 0
    const restarts = (ranFor > BACKOFF_MAX_MS ? 0 : record.restarts) + 1
    if (restarts > this.options.maxRestarts) {
      return this.fail(record, generation, `It stopped ${restarts} times in a row${exitCode !== undefined ? `, last with exit code ${exitCode}` : ''}`)
    }
    await this.update(record, { status: 'restarting', restarts, lastExitCode: exitCode })
    await this.note(name, `stopped on its own${exitCode !== undefined ? ` with exit code ${exitCode}` : ''}; restart ${restarts} of ${this.options.maxRestarts}`)
    const live = this.liveOf(name)
    await new Promise<void>((resolve) => {
      live.wake = resolve
      live.timer = setTimeout(resolve, backoffDelay(restarts, this.random))
    })
    delete live.timer
    delete live.wake
    if (this.stale(name, generation)) return
    const started = await this.runtime.docker(['start', containerName(name)], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (this.stale(name, generation)) return
    if (started.code !== 0) return this.fail(record, generation, `Docker did not start it again: ${lastLine(started.stderr)}`)
    await this.update(record, { status: 'running', startedAt: this.now().toISOString() })
    return this.watch(record, generation)
  }
}
