import { describe, expect, it } from 'vitest'
import { createApp } from './app.js'
import { loadConfig } from './config.js'
import { checkDeclaration } from './declaration.js'

const token = 't'.repeat(40)
const image = `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`
const declaration = {
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1, memoryMb: 512, diskMb: 1024 },
  capabilities: { network: { hosts: ['api.example.com'] }, uses: ['collections.products.read'] }
}

describe('a service\'s declaration (decision 0024)', () => {
  it('takes a pinned image with its limits and capabilities, and fills in defaults', () => {
    expect(checkDeclaration(declaration)).toEqual({ ok: true, declaration: { ...declaration, limits: { ...declaration.limits, pids: 256 }, ports: [] } })
  })

  it('refuses an image by tag, private hosts, unknown keys, odd limits and a port twice, saying where', () => {
    const problems = (input: unknown) => (checkDeclaration(input) as { problems: string[] }).problems
    expect(problems({ ...declaration, image: 'ghcr.io/acme/model:latest' })).toEqual(['image: Pin the image by its digest: <image>@sha256:<64 hex digits>'])
    expect(problems({ ...declaration, capabilities: { network: { hosts: ['10.0.0.5'] } } })[0]).toMatch(/^capabilities\.network\.hosts\.0:/)
    expect(problems({ ...declaration, capabilities: { network: { hosts: ['db.internal'] } } })[0]).toMatch(/public host name/)
    expect(problems({ ...declaration, privileged: true })[0]).toMatch(/privileged/)
    expect(problems({ ...declaration, limits: { cpus: 64, memoryMb: 512, diskMb: 1024 } })[0]).toMatch(/^limits\.cpus:/)
    expect(problems({ ...declaration, ports: [8080, 8080] })).toEqual(['ports: 8080 listed twice'])
    expect(problems({ ...declaration, ports: [80] })[0]).toMatch(/^ports\.0:/)
    expect(problems({ ...declaration, capabilities: { personalData: { purpose: 'Quotes', kept: 'person' } } })).toEqual(['ports: a service that keeps personal data serves a port, where it answers find and erase'])
  })
})

describe('the host\'s API', () => {
  const app = createApp({ SHADE_HOST_TOKEN: token })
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

describe('the host\'s settings', () => {
  it('needs a long token and the address of the instance API, and names what is wrong', () => {
    expect(loadConfig({ SHADE_HOST_TOKEN: token, SHADE_API_URL: 'http://shade-api:3000' })).toMatchObject({ SHADE_HOST_PORT: 8090 })
    expect(() => loadConfig({ SHADE_HOST_TOKEN: 'short', SHADE_API_URL: 'http://shade-api:3000' })).toThrow('SHADE_HOST_TOKEN must be at least 32 characters')
    // The instance's API, as the services reach it: required, http or https.
    expect(() => loadConfig({ SHADE_HOST_TOKEN: token })).toThrow('SHADE_API_URL')
    expect(() => loadConfig({ SHADE_HOST_TOKEN: token, SHADE_API_URL: 'ftp://shade-api' })).toThrow('SHADE_API_URL must be the http or https address')
    expect(loadConfig({ SHADE_HOST_TOKEN: token, SHADE_API_URL: 'https://api.example.org' }).SHADE_API_URL).toBe('https://api.example.org')
  })
})
