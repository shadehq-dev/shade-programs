import { describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import type { Recorder } from '../src/oversight.js'
import type { ServiceManager } from '../src/services.js'

const token = 't'.repeat(40)
const image = `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`
const declaration = {
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1, memoryMb: 512, diskMb: 1024 },
  capabilities: { network: { hosts: ['api.example.com'] }, uses: ['collections.products.read'] }
}

describe('the host\'s API', () => {
  const app = createApp({ SHADE_SERVICES_TOKEN: token }, {} as ServiceManager, {} as Recorder)
  const check = (body: unknown, auth = `Bearer ${token}`) => app.request('/v1/services/check', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: auth } })

  it('answers its health without a token', async () => {
    expect(await (await app.request('/health')).json()).toEqual({ ok: true })
  })

  it('answers its instance only, with the shared token', async () => {
    expect((await check(declaration, '')).status).toBe(401)
    expect((await check(declaration, `Bearer ${'x'.repeat(40)}`)).status).toBe(401)
    expect((await check(declaration, `Bearer ${token.slice(1)}`)).status).toBe(401)
    expect((await check(declaration)).status).toBe(200)
  })

  it('checks a declaration: its normal form, or each problem', async () => {
    expect(await (await check(declaration)).json()).toMatchObject({ declaration: { name: 'price-model', limits: { pids: 256 } } })
    const refused = await check({ ...declaration, image: 'ghcr.io/acme/model:latest' })
    expect(refused.status).toBe(422)
    expect(await refused.json()).toMatchObject({ error: { code: 'VALIDATION', problems: ['image: Pin the image by its digest: <image>@sha256:<64 hex digits>'] } })
    expect((await app.request('/v1/nothing', { headers: { authorization: `Bearer ${token}` } })).status).toBe(404)
  })
})
