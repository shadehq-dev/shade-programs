import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { dockerCli } from './runtime.js'
import { ServiceManager } from './services.js'
import { Store } from './store.js'

// The host's process: its settings, its state, the services that should run, then its API on its port.
const config = loadConfig()
const store = await Store.open(config.SHADE_HOST_DATA)
const services = new ServiceManager({
  runtime: dockerCli(config.SHADE_HOST_DOCKER),
  store,
  gvisor: config.SHADE_HOST_GVISOR,
  storageLimit: config.SHADE_HOST_STORAGE_LIMIT,
  maxRestarts: config.SHADE_HOST_MAX_RESTARTS
})
await services.resume().catch(error => console.error(`[shade-host] could not resume the services: ${(error as Error).message}`))
serve({ fetch: createApp(config, services).fetch, port: config.SHADE_HOST_PORT }, info => console.info(`[shade-host] listening on ${info.port}`))
