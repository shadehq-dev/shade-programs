import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ServiceDeclaration } from '../src/declaration.js'
import { ServiceManager } from '../src/services.js'
import { Store } from '../src/store.js'
import { fakeDocker, IMAGE as image } from './testing/docker.js'

const API_URL = 'http://shade-api:3000'
const declaration = ServiceDeclaration.parse({
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1.5, memoryMb: 512, diskMb: 1024, pids: 128 },
  capabilities: { network: { hosts: ['api.example.com'] } }
})

describe('the host\'s state', () => {
  it('is kept in a JSON file and read back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shade-services-'))
    const store = await Store.open(dir)
    const manager = new ServiceManager({ runtime: fakeDocker().runtime, store, gvisor: 'on', storageLimit: 'auto', maxRestarts: 3, apiUrl: API_URL, egressPort: 3128 })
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
