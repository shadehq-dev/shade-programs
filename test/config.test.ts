import { describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'

const token = 't'.repeat(40)

describe('the host\'s settings', () => {
  it('needs a long token and the address of the instance API, and names what is wrong', () => {
    expect(loadConfig({ SHADE_SERVICES_TOKEN: token, SHADE_API_URL: 'http://shade-api:3000' })).toMatchObject({ SHADE_SERVICES_PORT: 8090 })
    expect(() => loadConfig({ SHADE_SERVICES_TOKEN: 'short', SHADE_API_URL: 'http://shade-api:3000' })).toThrow('SHADE_SERVICES_TOKEN must be at least 32 characters')
    // The instance's API, as the services reach it: required, http or https.
    expect(() => loadConfig({ SHADE_SERVICES_TOKEN: token })).toThrow('SHADE_API_URL')
    expect(() => loadConfig({ SHADE_SERVICES_TOKEN: token, SHADE_API_URL: 'ftp://shade-api' })).toThrow('SHADE_API_URL must be the http or https address')
    expect(loadConfig({ SHADE_SERVICES_TOKEN: token, SHADE_API_URL: 'https://api.example.org' }).SHADE_API_URL).toBe('https://api.example.org')
  })
})
