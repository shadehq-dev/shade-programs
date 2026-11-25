import { describe, expect, it } from 'vitest'
import { isInternalAddress } from '../src/networks.js'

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
