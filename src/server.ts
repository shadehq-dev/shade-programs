import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { EgressProxy } from './egress.js'
import { Recorder } from './oversight.js'
import { dockerCli } from './runtime.js'
import { ProgramManager } from './programs.js'
import { Store } from './store.js'

// The host's process: its settings, its state, the egress proxy, the programs that should run, the copying of their
// logs and metrics, then its API on its port.
const config = loadConfig()
const store = await Store.open(config.SHADE_PROGRAMS_DATA)
const runtime = dockerCli(config.SHADE_PROGRAMS_DOCKER)
const recorder = new Recorder({
  runtime,
  dir: config.SHADE_PROGRAMS_DATA,
  keepDays: config.SHADE_PROGRAMS_KEEP_DAYS,
  programs: () => [...store.programs.values()].map(record => ({ name: record.declaration.name, running: record.status === 'running' }))
})
const programs = new ProgramManager({
  runtime,
  store,
  gvisor: config.SHADE_PROGRAMS_GVISOR,
  storageLimit: config.SHADE_PROGRAMS_STORAGE_LIMIT,
  maxRestarts: config.SHADE_PROGRAMS_MAX_RESTARTS,
  apiUrl: config.SHADE_API_URL,
  egressPort: config.SHADE_PROGRAMS_EGRESS_PORT,
  hostContainer: config.SHADE_PROGRAMS_CONTAINER,
  recorder
})
const egress = new EgressProxy({
  grantOf: name => programs.egressGrant(name),
  apiOrigin: config.SHADE_API_URL,
  onDecision: (name, line) => {
    if (name && store.programs.has(name)) void recorder.note(name, line).catch(() => {})
    else console.warn(`[shade-programs] ${line}`)
  }
})
await egress.listen(config.SHADE_PROGRAMS_EGRESS_PORT)
console.info(`[shade-programs] egress proxy on ${config.SHADE_PROGRAMS_EGRESS_PORT}`)
await programs.resume().catch(error => console.error(`[shade-programs] could not resume the programs: ${(error as Error).message}`))
recorder.start()
const api = serve({ fetch: createApp(config, programs, recorder).fetch, port: config.SHADE_PROGRAMS_PORT }, info => console.info(`[shade-programs] listening on ${info.port}`))

/** How long a stop waits for open connections before the process exits anyway. */
const STOP_GRACE_MS = 10_000

// A stop (SIGTERM from the container runtime, SIGINT from a terminal): no new work, then the programs' timers, then the
// proxy, then exit. The programs' containers go on running; the next start picks them up (`programs.resume`).
let stopping = false
const stop = (signal: string) => {
  if (stopping) return
  stopping = true
  console.info(`[shade-programs] ${signal}: stopping`)
  setTimeout(() => process.exit(1), STOP_GRACE_MS).unref()
  api.close()
  recorder.stop()
  programs.close()
  egress.close().then(() => process.exit(0), () => process.exit(1))
}
process.once('SIGTERM', () => stop('SIGTERM'))
process.once('SIGINT', () => stop('SIGINT'))
