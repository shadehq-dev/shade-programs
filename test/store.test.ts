import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ProgramDeclaration } from '../src/declaration.js'
import { ProgramManager } from '../src/programs.js'
import { Store } from '../src/store.js'
import { fakeDocker, IMAGE as image } from './testing/docker.js'

const API_URL = 'http://shade-api:3000'
const declaration = ProgramDeclaration.parse({
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1.5, memoryMb: 512, diskMb: 1024, pids: 128 },
  capabilities: { network: { hosts: ['api.example.com'] } }
})

describe('the host\'s state', () => {
  it('is kept in a JSON file and read back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shade-programs-'))
    const store = await Store.open(dir)
    const manager = new ProgramManager({ runtime: fakeDocker().runtime, store, storageLimit: 'auto', maxRestarts: 3, apiUrl: API_URL, egressPort: 3128 })
    await manager.register(declaration)
    const again = await Store.open(dir)
    expect(again.programs.get('price-model')).toMatchObject({ desired: 'stopped', status: 'stopped', declaration: { image } })
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))).toHaveProperty('programs.price-model')
    // Only the host's user reads it: it holds the programs' tokens.
    if (process.platform !== 'win32') {
      expect((await stat(join(dir, 'state.json'))).mode & 0o777).toBe(0o600)
    }
  })

  it('reads a state file that still holds the old trusted flag, and drops it on the next save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shade-programs-'))
    const old = { declaration, trusted: true, approvedAt: '2026-11-04T10:00:00.000Z', desired: 'stopped', status: 'stopped', restarts: 0 }
    await writeFile(join(dir, 'state.json'), JSON.stringify({ programs: { 'price-model': old } }))
    const store = await Store.open(dir)
    expect(store.programs.get('price-model')).toMatchObject({ desired: 'stopped', declaration: { image } })
    expect(store.programs.get('price-model')).not.toHaveProperty('trusted')
    await store.save()
    expect(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).programs['price-model']).not.toHaveProperty('trusted')
  })
})
