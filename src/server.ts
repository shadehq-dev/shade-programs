import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { EgressProxy } from './egress.js'
import { Recorder } from './oversight.js'
import { dockerCli } from './runtime.js'
import { ServiceManager } from './services.js'
import { Store } from './store.js'

// The host's process: its settings, its state, the egress proxy, the services that should run, the copying of their
// logs and metrics, then its API on its port.
const config = loadConfig()
const store = await Store.open(config.SHADE_SERVICES_DATA)
const runtime = dockerCli(config.SHADE_SERVICES_DOCKER)
const recorder = new Recorder({
  runtime,
  dir: config.SHADE_SERVICES_DATA,
  keepDays: config.SHADE_SERVICES_KEEP_DAYS,
  services: () => [...store.services.values()].map(record => ({ name: record.declaration.name, running: record.status === 'running' }))
})
const services = new ServiceManager({
  runtime,
  store,
  gvisor: config.SHADE_SERVICES_GVISOR,
  storageLimit: config.SHADE_SERVICES_STORAGE_LIMIT,
  maxRestarts: config.SHADE_SERVICES_MAX_RESTARTS,
  apiUrl: config.SHADE_API_URL,
  egressPort: config.SHADE_SERVICES_EGRESS_PORT,
  hostContainer: config.SHADE_SERVICES_CONTAINER,
  recorder
})
const egress = new EgressProxy({
  grantOf: name => services.egressGrant(name),
  apiOrigin: config.SHADE_API_URL,
  onDecision: (name, line) => {
    if (name && store.services.has(name)) void recorder.note(name, line).catch(() => {})
    else console.warn(`[shade-services] ${line}`)
  }
})
await egress.listen(config.SHADE_SERVICES_EGRESS_PORT)
console.info(`[shade-services] egress proxy on ${config.SHADE_SERVICES_EGRESS_PORT}`)
await services.resume().catch(error => console.error(`[shade-services] could not resume the services: ${(error as Error).message}`))
recorder.start()
serve({ fetch: createApp(config, services, recorder).fetch, port: config.SHADE_SERVICES_PORT }, info => console.info(`[shade-services] listening on ${info.port}`))
