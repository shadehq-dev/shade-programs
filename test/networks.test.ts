import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isInternalAddress } from '../src/networks.js'

/** The ranges of a table in a source file, as `[first address, prefix length]` pairs in the order written. */
function ranges(file: string, table: string): string[] {
  const text = readFileSync(file, 'utf8')
  const body = new RegExp(`const ${table}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\n\\]`).exec(text)?.[1]
  return [...(body ?? '').matchAll(/\['([^']+)',\s*(\d+)\]/g)].map(([, address, prefix]) => `${address}/${prefix}`)
}

const PUBLIC = '93.184.216.34'

describe('isInternalAddress (as SHADE\'s kernel/internal-networks.ts)', () => {
  it('knows every address that is not the public internet, in IPv4 and IPv6, mapped forms included', () => {
    const inside = [
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.100.100.200', '0.0.0.0',
      '192.0.0.192', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.7', '203.0.113.255', '224.0.0.1', '239.255.255.250', '255.255.255.255', '240.0.0.1',
      '::', '::1', '::127.0.0.1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::FFFF:10.0.0.1', '::ffff:0:a9fe:a9fe', '64:ff9b::7f00:1',
      '64:ff9b::10.0.0.1', '64:ff9b:1::1', '2002:7f00:1::', '2002:a9fe:a9fe::1', 'fd00:ec2::254', 'fc00::1', 'fe80::1', 'fe80::1%eth0',
      'fec0::1', 'ff02::1', '100::1', '2001::1',
      'localhost', '127.1', '2130706433', '0177.0.0.1', ''
    ]
    for (const ip of inside) expect(isInternalAddress(ip), ip).toBe(true)
    for (const ip of [PUBLIC, '8.8.8.8', '1.1.1.1', '100.63.255.255', '172.32.0.1', '2606:4700:4700::1111', '2001:db8::1', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1']) {
      expect(isInternalAddress(ip), ip).toBe(false)
    }
  })
})

describe('the ranges kept in SHADE', () => {
  const kernel = ['../shade/shade/kernel/internal-networks.ts', '../shade-workspace/shade/shade/kernel/internal-networks.ts'].map(path => resolve(import.meta.dirname, '..', path)).find(existsSync)

  for (const table of ['NON_PUBLIC_V4', 'NON_PUBLIC_V6']) {
    it(`${table} is the same here and in SHADE's kernel/internal-networks.ts`, ({ skip }) => {
      if (!kernel) return skip('SHADE is not checked out next to shade-programs (../shade, or the workspace\'s ../shade-workspace/shade)')
      const ours = ranges(resolve(import.meta.dirname, '../src/networks.ts'), table)
      expect(ours.length).toBeGreaterThan(5)
      expect(ours).toEqual(ranges(kernel, table))
    })
  }
})
