import { describe, expect, it } from 'vitest'
import { checkDeclaration } from '../src/declaration.js'

const image = `ghcr.io/acme/model@sha256:${'a'.repeat(64)}`
const declaration = {
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1, memoryMb: 512, diskMb: 1024 },
  capabilities: { network: { hosts: ['api.example.com'] }, uses: ['collections.products.read'] }
}

describe('a service\'s declaration (decision 0002 point 14)', () => {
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
