import type { CommandResult, ContainerRuntime, RunOptions } from '../../src/runtime.js'
import { TRIVY_IMAGE } from '../../src/services.js'

/** The image the tests approve. */
export const IMAGE = `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`

export const ok = (stdout = '', stderr = ''): CommandResult => ({ code: 0, stdout, stderr })
export const failed = (stderr: string, stdout = ''): CommandResult => ({ code: 1, stdout, stderr })

export type Handler = (args: string[]) => CommandResult | Promise<CommandResult>

/** The kind of a call: `pull`, `scan`, `run`, `network create`… */
export function kindOf(args: string[]): string {
  if (args[0] === 'run') return args.includes(TRIVY_IMAGE) ? 'scan' : 'run'
  if (args[0] === 'image' || args[0] === 'network') return `${args[0]} ${args[1]}`
  return args[0]!
}

/**
 * A Docker that answers as a healthy one would, unless a handler (by the call's kind) says otherwise. Containers run
 * until `exit`. Every call is kept in `calls`.
 */
export function fakeDocker(handlers: Record<string, Handler> = {}) {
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
        case 'image inspect': return ok(`${JSON.stringify([IMAGE])}\n`)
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

/** A Docker whose `logs` and `stats` answer what the test sets in `state`. */
export function recordingDocker() {
  const state = { stdout: '', stderr: '', stats: '' }
  const docker = fakeDocker({
    logs: () => ok(state.stdout, state.stderr),
    stats: () => ok(state.stats)
  })
  return { ...docker, state }
}
