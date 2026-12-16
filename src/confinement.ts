import type { ProgramDeclaration } from './declaration.js'
import { containerName, networkName, PROGRAM_LABEL } from './names.js'

// How a program's container is confined (decision 0006 point 2.6): every flag of its `docker run`, and a last check on
// them, whatever built the arguments.

/** The user every program runs as: a fixed unprivileged uid:gid, never root (decided 3 December 2026). */
export const PROGRAM_USER = '65532:65532'

/**
 * The arguments of `docker run` for a program: confined as decision 0006 point 2.6 says. Exported for the tests, which
 * check every flag.
 */
export function runArgs(declaration: ProgramDeclaration, options: { storageLimit: boolean, env?: readonly string[], network?: string }): string[] {
  const { name, limits } = declaration
  const args = [
    'run', '--detach',
    '--name', containerName(name),
    '--hostname', name,
    '--label', `${PROGRAM_LABEL}=${name}`,
    '--network', options.network ?? networkName(name),
    '--user', PROGRAM_USER,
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
  // Names only: Docker takes each value from the `docker` command's environment, never from its arguments.
  for (const key of options.env ?? []) args.push('--env', key)
  args.push(declaration.image)
  assertConfined(args)
  return args
}

/** Flags no program ever gets, in any spelling: a last check on the arguments, whatever built them. */
const FORBIDDEN = new Set(['--privileged', '--cap-add', '--pid', '--ipc', '--uts', '--userns', '--cgroupns', '--cgroup-parent', '--device', '--device-cgroup-rule', '--gpus', '--volume', '-v', '--volumes-from', '--mount', '--publish', '-p', '--publish-all', '-P', '--net', '--network-alias', '--link', '--add-host', '--sysctl', '--oom-kill-disable', '--security-opt=', '--runtime', '--cidfile', '--env-file'])

/** Flags a program gets only with the values `runArgs` gives them, in either spelling. */
const ONLY = new Map([
  ['--user', [PROGRAM_USER]],
  ['--security-opt', ['no-new-privileges']],
  ['--log-driver', ['local']],
  ['--log-opt', ['max-size=10m', 'max-file=3']]
])

/**
 * Refuses arguments that would loosen a program's confinement. Every flag before the image is read in both spellings,
 * `--flag value` and `--flag=value`. A short flag stands alone, its value in the next argument: one joined to more
 * (`-v/host:/x`, `-dP`) is refused.
 */
export function assertConfined(args: string[]): void {
  const image = args.findIndex((arg, index) => index > 0 && !arg.startsWith('-') && !args[index - 1]!.startsWith('-'))
  const flags = image === -1 ? args : args.slice(0, image)
  let network: string | undefined
  flags.forEach((arg, index) => {
    if (arg.includes('docker.sock')) throw new Error('A program never gets the Docker socket')
    if (!arg.startsWith('-')) return
    if (!arg.startsWith('--') && arg.length !== 2) throw new Error(`A program never runs with ${arg.slice(0, 2)} joined to more: a short flag's value is its own argument`)
    const [flag, attached] = arg.startsWith('--') ? arg.split(/=(.*)/s) as [string, string | undefined] : [arg, undefined]
    const value = attached ?? flags[index + 1] ?? ''
    if (FORBIDDEN.has(flag) || (attached !== undefined && FORBIDDEN.has(`${flag}=`))) throw new Error(`A program never runs with ${flag}`)
    if (ONLY.has(flag) && !ONLY.get(flag)!.includes(value)) throw new Error(`A program never runs with ${flag} ${value}`)
    if (flag === '--network') {
      if (network !== undefined || !value.startsWith('shade-prog-')) throw new Error('A program runs on its own network only')
      network = value
    }
  })
  if (network === undefined) throw new Error('A program runs on its own network only')
}
