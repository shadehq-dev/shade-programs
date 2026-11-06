import { spawn } from 'node:child_process'

/*
 * How the host drives Docker (plan step H3): through the `docker` command, as Coolify does, never a Docker SDK.
 * Every call is an array of arguments given to `spawn`, never a shell string, so no value from a declaration can
 * become a command. Tests use a fake with the same shape.
 */

/** What one `docker` command answered. */
export interface CommandResult {
  /** Its exit code; -1 when it was stopped for taking too long or could not start. */
  code: number
  stdout: string
  stderr: string
}

export interface RunOptions {
  /** Stop the command after this long. None by default: `docker wait` waits as long as the container runs. */
  timeoutMs?: number
  /** Another `docker` command whose output is this one's input (`docker save … | docker run -i …`). */
  inputFrom?: string[]
  /**
   * Variables for the `docker` command's own environment, over the host's: the values of a container's `--env NAME`
   * (secrets never go in the arguments, which the process list shows).
   */
  env?: Readonly<Record<string, string>>
}

/** The one way the host reaches Docker. */
export interface ContainerRuntime {
  docker(args: string[], options?: RunOptions): Promise<CommandResult>
}

/** How long a quick `docker` command (anything but a pull, a scan or a wait) may take. */
export const COMMAND_TIMEOUT_MS = 60_000

/** The last line Docker wrote, for an error message. */
export const lastLine = (text: string) => text.trim().split('\n').at(-1)?.trim() || 'no message'

/** The most output kept from one command; the rest is dropped. */
const MAX_OUTPUT = 8 * 1024 * 1024

/** Collects a stream's text up to the cap. */
function collect(stream: NodeJS.ReadableStream | null): () => string {
  const chunks: Buffer[] = []
  let size = 0
  stream?.on('data', (chunk: Buffer) => {
    if (size >= MAX_OUTPUT) return
    chunks.push(chunk)
    size += chunk.length
  })
  return () => Buffer.concat(chunks).toString('utf8').slice(0, MAX_OUTPUT)
}

/** The real runtime: the `docker` command on this machine (or the one named by `binary`). */
export function dockerCli(binary = 'docker'): ContainerRuntime {
  return {
    docker(args, options = {}) {
      return new Promise((resolve) => {
        const child = spawn(binary, args, { stdio: [options.inputFrom ? 'pipe' : 'ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, ...(options.env ? { env: { ...process.env, ...options.env } } : {}) })
        const feeder = options.inputFrom ? spawn(binary, options.inputFrom, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true }) : undefined
        const stdout = collect(child.stdout)
        const stderr = collect(child.stderr)
        const feederErrors = collect(feeder?.stderr ?? null)
        if (feeder && child.stdin) {
          feeder.stdout?.pipe(child.stdin)
          // The reader may stop early (a scan that failed): its closed input is not our error.
          child.stdin.on('error', () => {})
        }
        let done = false
        const finish = (result: CommandResult) => {
          if (done) return
          done = true
          clearTimeout(timer)
          feeder?.kill()
          resolve(result)
        }
        const timer = options.timeoutMs
          ? setTimeout(() => {
              child.kill('SIGKILL')
              finish({ code: -1, stdout: stdout(), stderr: `${stderr()}\nStopped after ${options.timeoutMs} ms` })
            }, options.timeoutMs)
          : undefined
        child.on('error', error => finish({ code: -1, stdout: '', stderr: error.message }))
        feeder?.on('error', error => finish({ code: -1, stdout: '', stderr: error.message }))
        child.on('close', (code) => {
          const extra = feederErrors()
          finish({ code: code ?? -1, stdout: stdout(), stderr: extra ? `${stderr()}\n${extra}` : stderr() })
        })
      })
    }
  }
}
