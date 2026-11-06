import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { ServiceDeclaration } from '../src/declaration.js'
import { bytesOf, parseStats, Recorder, timestampNs } from '../src/oversight.js'
import type { CommandResult, ContainerRuntime } from '../src/runtime.js'
import { ServiceManager } from '../src/services.js'
import { Store } from '../src/store.js'

const ok = (stdout = '', stderr = ''): CommandResult => ({ code: 0, stdout, stderr })

/** A Docker whose `logs` and `stats` answer what the test sets. */
function fakeDocker() {
  const state = { stdout: '', stderr: '', stats: '' }
  const calls: string[][] = []
  const runtime: ContainerRuntime = {
    async docker(args) {
      calls.push(args)
      if (args[0] === 'logs') return ok(state.stdout, state.stderr)
      if (args[0] === 'stats') return ok(state.stats)
      return ok()
    }
  }
  return { runtime, state, calls }
}

async function setup(now = '2026-11-04T10:00:00.000Z') {
  const dir = await mkdtemp(join(tmpdir(), 'shade-host-oversight-'))
  const docker = fakeDocker()
  let clock = Date.parse(now)
  const recorder = new Recorder({ runtime: docker.runtime, dir, keepDays: 14, services: () => [{ name: 'price-model', running: true }], now: () => new Date(clock) })
  return { dir, docker, recorder, setNow: (iso: string) => (clock = Date.parse(iso)) }
}

describe('logs kept (decision 0024 point 7)', () => {
  it('copies new lines only, both streams in order, with the host\'s own lines among them', async () => {
    const { dir, docker, recorder } = await setup()
    docker.state.stdout = '2026-11-04T09:59:58.1Z ready\n2026-11-04T09:59:59.123456789Z serving\n'
    docker.state.stderr = '2026-11-04T09:59:58.5Z warning: slow\n'
    await recorder.collect('price-model')
    expect(docker.calls.at(-1)).toEqual(['logs', '--timestamps', 'shade-svc-price-model'])

    // Docker answers from the cursor's second again: what was copied is skipped.
    docker.state.stdout = '2026-11-04T09:59:59.123456789Z serving\n2026-11-04T10:00:00.5Z request\n'
    docker.state.stderr = ''
    await recorder.note('price-model', 'egress allowed api.example.com:443 (93.184.216.34)')
    await recorder.collect('price-model')
    expect(docker.calls.at(-1)).toEqual(['logs', '--timestamps', '--since', '2026-11-04T09:59:59.123456789Z', 'shade-svc-price-model'])

    expect(await recorder.logs('price-model', { lines: 10 })).toEqual([
      '2026-11-04T09:59:58.100Z stdout ready',
      '2026-11-04T09:59:58.500Z stderr warning: slow',
      '2026-11-04T09:59:59.123Z stdout serving',
      '2026-11-04T10:00:00.000Z host egress allowed api.example.com:443 (93.184.216.34)',
      '2026-11-04T10:00:00.500Z stdout request'
    ])
    expect(await recorder.logs('price-model', { lines: 2 })).toHaveLength(2)
    expect(await recorder.logs('price-model', { lines: 10, since: '2026-11-04T10:00:00.000Z' })).toHaveLength(2)
    expect(await readFile(join(dir, 'logs', 'price-model', 'cursor'), 'utf8')).toBe('2026-11-04T10:00:00.5Z\n')

    // A new recorder (the host restarted) goes on from the cursor kept on disk.
    const again = new Recorder({ runtime: docker.runtime, dir, keepDays: 14, services: () => [] })
    await again.collect('price-model')
    expect(docker.calls.at(-1)).toEqual(['logs', '--timestamps', '--since', '2026-11-04T10:00:00.5Z', 'shade-svc-price-model'])
    expect(await again.logs('price-model', { lines: 100 })).toHaveLength(5)
  })

  it('keeps a service\'s control characters from forging lines', async () => {
    const { docker, recorder } = await setup()
    docker.state.stdout = '2026-11-04T10:00:00Z a\rb\u001b[31m\n'
    await recorder.collect('price-model')
    expect(await recorder.logs('price-model', { lines: 10 })).toEqual(['2026-11-04T10:00:00.000Z stdout a?b?[31m'])
  })

  it('removes the days older than the period kept', async () => {
    const { dir, recorder, setNow } = await setup()
    for (const kind of ['logs', 'metrics']) await mkdir(join(dir, kind, 'price-model'), { recursive: true })
    for (const day of ['2026-10-20', '2026-10-21', '2026-11-03']) {
      await writeFile(join(dir, 'logs', 'price-model', `${day}.log`), `${day}T00:00:00.000Z stdout x\n`)
      await writeFile(join(dir, 'metrics', 'price-model', `${day}.jsonl`), '{}\n')
    }
    await writeFile(join(dir, 'logs', 'price-model', 'cursor'), '2026-11-03T00:00:00Z\n')
    setNow('2026-11-04T10:00:00.000Z')
    await recorder.prune()
    expect((await readdir(join(dir, 'logs', 'price-model'))).sort()).toEqual(['2026-10-21.log', '2026-11-03.log', 'cursor'])
    expect((await readdir(join(dir, 'metrics', 'price-model'))).sort()).toEqual(['2026-10-21.jsonl', '2026-11-03.jsonl'])
  })
})

describe('metrics kept', () => {
  it('reads docker stats as numbers', () => {
    expect(bytesOf('12.5MiB')).toBe(13_107_200)
    expect(bytesOf('1.2kB')).toBe(1200)
    expect(bytesOf('0B')).toBe(0)
    expect(bytesOf('nonsense')).toBe(0)
    expect(timestampNs('2026-11-04T10:00:00.5Z')).toBe(BigInt(Date.parse('2026-11-04T10:00:00Z')) * 1_000_000n + 500_000_000n)
    expect(timestampNs('garbage')).toBeNull()
    const line = JSON.stringify({ Name: 'shade-svc-price-model', CPUPerc: '12.50%', MemUsage: '64MiB / 512MiB', NetIO: '1.5kB / 300B', BlockIO: '4MB / 0B', PIDs: '7' })
    expect(parseStats(line, '2026-11-04T10:00:00.000Z')).toEqual({
      container: 'shade-svc-price-model',
      sample: { at: '2026-11-04T10:00:00.000Z', cpuPercent: 12.5, memoryBytes: 67_108_864, memoryLimitBytes: 536_870_912, pids: 7, netRxBytes: 1500, netTxBytes: 300, blockReadBytes: 4_000_000, blockWriteBytes: 0 }
    })
    expect(parseStats('not json', '')).toBeUndefined()
  })

  it('samples the running services and serves them from a time on', async () => {
    const { docker, recorder, setNow } = await setup()
    docker.state.stats = `${JSON.stringify({ Name: 'shade-svc-price-model', CPUPerc: '1.00%', MemUsage: '10MiB / 512MiB', NetIO: '0B / 0B', BlockIO: '0B / 0B', PIDs: '3' })}\n${JSON.stringify({ Name: 'someone-else', CPUPerc: '99%' })}\n`
    await recorder.tick()
    expect(docker.calls.at(-1)).toEqual(['stats', '--no-stream', '--format', '{{json .}}', 'shade-svc-price-model'])
    setNow('2026-11-05T00:00:30.000Z')
    await recorder.tick()
    const all = await recorder.metrics('price-model', { since: '2026-11-04T00:00:00.000Z', limit: 100 })
    expect(all.map(sample => sample.at)).toEqual(['2026-11-04T10:00:00.000Z', '2026-11-05T00:00:30.000Z'])
    expect(all[0]).toMatchObject({ cpuPercent: 1, memoryBytes: 10_485_760, pids: 3 })
    expect(await recorder.metrics('price-model', { since: '2026-11-05T00:00:00.000Z', limit: 100 })).toHaveLength(1)
  })
})

describe('the logs and metrics API', () => {
  it('serves the kept logs and samples of a registered service', async () => {
    const { dir, docker, recorder } = await setup()
    const store = await Store.open(dir)
    const manager = new ServiceManager({ runtime: docker.runtime, store, gvisor: 'off', storageLimit: 'off', maxRestarts: 3, apiUrl: 'http://shade-api:3000', recorder })
    await manager.register(ServiceDeclaration.parse({ name: 'price-model', description: 'x', image: `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`, limits: { cpus: 1, memoryMb: 64, diskMb: 16 } }), true)
    docker.state.stdout = '2026-11-04T09:00:00Z hello\n'
    docker.state.stats = `${JSON.stringify({ Name: 'shade-svc-price-model', CPUPerc: '2%', MemUsage: '1MiB / 64MiB', NetIO: '0B / 0B', BlockIO: '0B / 0B', PIDs: '1' })}\n`
    await recorder.tick()

    const token = 't'.repeat(40)
    const app = createApp({ SHADE_HOST_TOKEN: token }, manager, recorder)
    const get = (path: string) => app.request(path, { headers: { authorization: `Bearer ${token}` } })
    expect(await (await get('/v1/services/price-model/logs?lines=5')).json()).toEqual({ lines: ['2026-11-04T09:00:00.000Z stdout hello'] })
    expect((await get('/v1/services/price-model/logs?since=yesterday')).status).toBe(422)
    expect(await (await get('/v1/services/price-model/metrics?since=2026-11-04T00:00:00Z')).json()).toMatchObject({ samples: [{ cpuPercent: 2, pids: 1 }] })
    expect((await get('/v1/services/nothing/metrics')).status).toBe(404)
    expect((await get('/v1/services/nothing/logs')).status).toBe(404)
  })
})
