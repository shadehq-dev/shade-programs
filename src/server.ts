import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { loadConfig } from './config.js'

// The host's process: its settings, then its API on its port.
const config = loadConfig()
serve({ fetch: createApp(config).fetch, port: config.SHADE_HOST_PORT }, info => console.info(`[shade-host] listening on ${info.port}`))
