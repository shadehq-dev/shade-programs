import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ServiceDeclaration } from '../src/declaration.js'
import type { CommandResult, ContainerRuntime, RunOptions } from '../src/runtime.js'
import { ServiceManager, TRIVY_IMAGE } from '../src/services.js'
import { Store } from '../src/store.js'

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
