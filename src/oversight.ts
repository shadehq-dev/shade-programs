import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { COMMAND_TIMEOUT_MS, type ContainerRuntime } from './runtime.js'
import { containerName } from './names.js'

/*
 * Logs and metrics kept for a set period (decision 0002 point 14.7; plan step H4). Every half minute the host copies what
 * each program wrote (`docker logs --since`) and a `docker stats` sample into files of one day each, under the data
 * folder: logs/<program>/<day>.log and metrics/<program>/<day>.jsonl. The host's own lines about a program (its
 * egress decisions, its starts and failures) go into the same log. Days older than SHADE_PROGRAMS_KEEP_DAYS are
 * removed.
 */

const COLLECT_INTERVAL_MS = 30_000
const PRUNE_INTERVAL_MS = 60 * 60_000
export const DAY_MS = 24 * 60 * 60_000

/** Where a line came from: the program's output, or the host. */
type LogStream = 'stdout' | 'stderr' | 'host'

/** One `docker stats` sample. */
export interface MetricSample {
  at: string
  cpuPercent: number
  memoryBytes: number
  memoryLimitBytes: number
  pids: number
  netRxBytes: number
  netTxBytes: number
  blockReadBytes: number
  blockWriteBytes: number
}

/** A Docker timestamp (RFC 3339 with up to nine decimals) as nanoseconds since 1970, or null. */
export function timestampNs(text: string): bigint | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(text)
  if (!match) return null
  const seconds = Date.parse(`${match[1]}Z`)
  if (Number.isNaN(seconds)) return null
  return BigInt(seconds) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'))
}

const UNITS: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 }

/** `12.5MiB` as bytes; 0 when it cannot be read. */
export function bytesOf(text: string): number {
  const match = /^([\d.]+)\s*([A-Za-z]+)$/.exec(text.trim())
  if (!match) return 0
  return Math.round(Number(match[1]) * (UNITS[match[2]!] ?? 0))
}

/** `a / b` as the two sizes in bytes. */
const pairOf = (text: unknown): [number, number] => {
  const [a = '', b = ''] = String(text ?? '').split('/')
  return [bytesOf(a), bytesOf(b)]
}

/** One line of `docker stats --format '{{json .}}'` as a sample. */
export function parseStats(line: string, at: string): { container: string, sample: MetricSample } | undefined {
  let row: Record<string, unknown>
  try {
    row = JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (typeof row.Name !== 'string') return undefined
  const [memoryBytes, memoryLimitBytes] = pairOf(row.MemUsage)
  const [netRxBytes, netTxBytes] = pairOf(row.NetIO)
  const [blockReadBytes, blockWriteBytes] = pairOf(row.BlockIO)
  return {
    container: row.Name,
    sample: { at, cpuPercent: Number.parseFloat(String(row.CPUPerc ?? '0')) || 0, memoryBytes, memoryLimitBytes, pids: Number.parseInt(String(row.PIDs ?? '0'), 10) || 0, netRxBytes, netTxBytes, blockReadBytes, blockWriteBytes }
  }
}

const dayOf = (iso: string) => iso.slice(0, 10)
/** A line's text on one line: no newline or control character of the program's can forge another line. */
const oneLine = (text: string) => text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '?')

export interface RecorderOptions {
  runtime: ContainerRuntime
  /** The data folder: logs/ and metrics/ go in it. */
  dir: string
  keepDays: number
  /** The programs there are, and which of them run (their containers are sampled). */
  programs: () => { name: string, running: boolean }[]
  now?: () => Date
}

export class Recorder {
  /** The last copied timestamp of each program's log, in nanoseconds and as Docker wrote it. */
  private readonly cursors = new Map<string, { ns: bigint, text: string }>()
  private timer: ReturnType<typeof setInterval> | undefined
  private pruneTimer: ReturnType<typeof setInterval> | undefined
  private collecting = new Map<string, Promise<void>>()
  private readonly now: () => Date

  constructor(private readonly options: RecorderOptions) {
    this.now = options.now ?? (() => new Date())
  }

  private logDir(program: string) {
    return join(this.options.dir, 'logs', program)
  }

  private metricDir(program: string) {
    return join(this.options.dir, 'metrics', program)
  }

  /** Copies, samples and removes old days on a timer. */
  start(): void {
    this.timer = setInterval(() => void this.tick().catch(error => console.error(`[shade-programs] oversight: ${(error as Error).message}`)), COLLECT_INTERVAL_MS)
    this.pruneTimer = setInterval(() => void this.prune().catch(() => {}), PRUNE_INTERVAL_MS)
    void this.prune().catch(() => {})
  }

  stop(): void {
    clearInterval(this.timer)
    clearInterval(this.pruneTimer)
  }

  /** One round: every program's new lines, and a sample of the running ones. */
  async tick(): Promise<void> {
    const programs = this.options.programs()
    for (const program of programs) await this.collect(program.name)
    await this.sample(programs.filter(program => program.running).map(program => program.name))
  }

  /** A line of the host's own about a program. */
  async note(program: string, text: string): Promise<void> {
    await this.append(program, [{ at: this.now().toISOString(), stream: 'host', text }])
  }

  private async append(program: string, lines: { at: string, stream: LogStream, text: string }[]): Promise<void> {
    if (!lines.length) return
    const byDay = new Map<string, string[]>()
    for (const line of lines) {
      const day = dayOf(line.at)
      const list = byDay.get(day) ?? []
      list.push(`${line.at} ${line.stream} ${oneLine(line.text)}`)
      byDay.set(day, list)
    }
    await mkdir(this.logDir(program), { recursive: true })
    for (const [day, list] of byDay) await appendFile(join(this.logDir(program), `${day}.log`), `${list.join('\n')}\n`)
  }

  private async cursorOf(program: string): Promise<{ ns: bigint, text: string } | undefined> {
    const known = this.cursors.get(program)
    if (known) return known
    const text = await readFile(join(this.logDir(program), 'cursor'), 'utf8').then(value => value.trim(), () => '')
    const ns = timestampNs(text)
    if (ns === null) return undefined
    const cursor = { ns, text }
    this.cursors.set(program, cursor)
    return cursor
  }

  /** Copies the lines the program wrote since the last copy. One copy at a time per program. */
  collect(program: string): Promise<void> {
    const running = this.collecting.get(program)
    if (running) return running
    const work = this.copy(program).finally(() => this.collecting.delete(program))
    this.collecting.set(program, work)
    return work
  }

  private async copy(program: string): Promise<void> {
    const cursor = await this.cursorOf(program)
    const result = await this.options.runtime.docker(['logs', '--timestamps', ...(cursor ? ['--since', cursor.text] : []), containerName(program)], { timeoutMs: COMMAND_TIMEOUT_MS })
    if (result.code !== 0) return
    const lines: { ns: bigint, at: string, stamp: string, stream: LogStream, text: string }[] = []
    for (const [stream, output] of [['stdout', result.stdout], ['stderr', result.stderr]] as const) {
      for (const raw of output.split('\n')) {
        const space = raw.indexOf(' ')
        const stamp = space > 0 ? raw.slice(0, space) : raw
        const ns = timestampNs(stamp)
        // `--since` includes its own second: what was copied before is skipped.
        if (ns === null || (cursor && ns <= cursor.ns)) continue
        lines.push({ ns, at: new Date(Number(ns / 1_000_000n)).toISOString(), stamp, stream, text: space > 0 ? raw.slice(space + 1) : '' })
      }
    }
    if (!lines.length) return
    lines.sort((a, b) => (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0))
    await this.append(program, lines)
    const last = lines.at(-1)!
    this.cursors.set(program, { ns: last.ns, text: last.stamp })
    await writeFile(join(this.logDir(program), 'cursor'), `${last.stamp}\n`)
  }

  /** One `docker stats` sample of each running program. */
  async sample(programs: string[]): Promise<void> {
    if (!programs.length) return
    const result = await this.options.runtime.docker(['stats', '--no-stream', '--format', '{{json .}}', ...programs.map(containerName)], { timeoutMs: COMMAND_TIMEOUT_MS })
    const at = this.now().toISOString()
    for (const line of result.stdout.split('\n')) {
      const parsed = parseStats(line, at)
      const program = parsed && programs.find(name => containerName(name) === parsed.container)
      if (!parsed || !program) continue
      await mkdir(this.metricDir(program), { recursive: true })
      await appendFile(join(this.metricDir(program), `${dayOf(at)}.jsonl`), `${JSON.stringify(parsed.sample)}\n`)
    }
  }

  /** Removes the days older than the period kept. */
  async prune(): Promise<void> {
    const oldest = dayOf(new Date(this.now().getTime() - this.options.keepDays * DAY_MS).toISOString())
    for (const kind of ['logs', 'metrics']) {
      const root = join(this.options.dir, kind)
      const programs = await readdir(root).catch(() => [] as string[])
      for (const program of programs) {
        for (const file of await readdir(join(root, program)).catch(() => [] as string[])) {
          const day = /^(\d{4}-\d{2}-\d{2})\./.exec(file)?.[1]
          if (day && day < oldest) await rm(join(root, program, file), { force: true })
        }
      }
    }
  }

  /** The days kept for a program, newest first. */
  private async days(dir: string, extension: string): Promise<string[]> {
    const files = await readdir(dir).catch(() => [] as string[])
    return files.filter(file => file.endsWith(extension) && /^\d{4}-\d{2}-\d{2}\./.test(file)).sort().reverse()
  }

  /** The last `lines` lines kept (after `since`, when given), oldest first. Fresh lines are copied first. */
  async logs(program: string, options: { lines: number, since?: string }): Promise<string[]> {
    await this.collect(program)
    const found: string[] = []
    for (const file of await this.days(this.logDir(program), '.log')) {
      if (options.since && file.slice(0, 10) < dayOf(options.since)) break
      const text = await readFile(join(this.logDir(program), file), 'utf8')
      const lines = text.split('\n').filter(line => line !== '' && (!options.since || line.slice(0, 24) >= options.since))
      found.unshift(...lines)
      if (found.length >= options.lines) break
    }
    return found.slice(-options.lines)
  }

  /** The samples kept from `since` on, oldest first, at most `limit`. */
  async metrics(program: string, options: { since: string, limit: number }): Promise<MetricSample[]> {
    const samples: MetricSample[] = []
    const days = (await this.days(this.metricDir(program), '.jsonl')).filter(file => file.slice(0, 10) >= dayOf(options.since)).reverse()
    for (const file of days) {
      const text = await readFile(join(this.metricDir(program), file), 'utf8')
      for (const line of text.split('\n')) {
        if (!line) continue
        const sample = JSON.parse(line) as MetricSample
        if (sample.at >= options.since) samples.push(sample)
      }
    }
    return samples.slice(-options.limit)
  }
}
