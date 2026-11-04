import { createServer, connect, type Server, type Socket } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EgressProxy } from './egress.js'
import { isInternalAddress } from './networks.js'

const PUBLIC = '93.184.216.34'
const token = 'k'.repeat(48)

/** Names and what DNS answers for them: the proxy never asks the real DNS here. */
const DNS: Record<string, string[]> = {
  'api.example.com': [PUBLIC],
  'rebind.example.com': ['10.0.0.5'],
  'mixed.example.com': [PUBLIC, '127.0.0.1'],
  'metadata.example.com': ['::ffff:169.254.169.254'],
  'empty.example.com': []
}

let echo: Server
let echoPort: number
let proxy: EgressProxy
let proxyPort: number
const dialed: string[] = []
const decisions: string[] = []

beforeAll(async () => {
  // Stands in for the internet: whatever it gets, it sends back.
  echo = createServer(socket => socket.pipe(socket))
  await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve))
  echoPort = (echo.address() as { port: number }).port
  proxy = new EgressProxy({
    grantOf: name => (name === 'price-model' ? { token, hosts: [...Object.keys(DNS), 'gone.example.com'] } : undefined),
    onDecision: (service, line) => decisions.push(`${service ?? '-'}: ${line}`),
    resolve: async (host) => {
      const answer = DNS[host]
      if (!answer) throw new Error('ENOTFOUND')
      return answer
    },
    dial: (address, port) => {
      dialed.push(`${address}:${port}`)
      return { host: '127.0.0.1', port: echoPort }
    }
  })
  proxyPort = await proxy.listen(0, '127.0.0.1')
})

afterAll(async () => {
  await proxy.close()
  await new Promise(resolve => echo.close(resolve))
})

const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`

/** Sends a request to the proxy and reads its answer's head; the socket stays open for a tunnel. */
async function ask(head: string): Promise<{ status: number, text: string, socket: Socket }> {
  const socket = connect(proxyPort, '127.0.0.1')
  socket.write(head)
  let received = ''
  await new Promise<void>((resolve) => {
    const read = (chunk: Buffer) => {
      received += chunk.toString('utf8')
      if (received.includes('\r\n\r\n')) {
        socket.off('data', read)
        // A refusal's body comes with the head or just after it.
        setTimeout(resolve, 20)
      }
    }
    socket.on('data', read)
    socket.on('close', () => resolve())
  })
  return { status: Number(received.split(' ')[1]), text: received, socket }
}

const tunnel = (target: string, auth = basic('price-model', token)) => ask(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`)

describe('the egress proxy (decision 0024 point 7)', () => {
  it('opens a tunnel to a declared host over 443, to the address it checked', async () => {
    dialed.length = 0
    const { status, socket } = await tunnel('api.example.com:443')
    expect(status).toBe(200)
    expect(dialed).toEqual([`${PUBLIC}:443`])
    socket.write('ping')
    const back = await new Promise<string>(resolve => socket.once('data', chunk => resolve(chunk.toString())))
    expect(back).toBe('ping')
    socket.destroy()
    expect(decisions).toContain(`price-model: egress allowed api.example.com:443 (${PUBLIC})`)
  })

  it('refuses a host the declaration does not name, another port and an address', async () => {
    dialed.length = 0
    expect((await tunnel('other.example.com:443')).status).toBe(403)
    expect((await tunnel('api.example.com:80')).status).toBe(403)
    expect((await tunnel('api.example.com:8443')).status).toBe(403)
    expect((await tunnel(`${PUBLIC}:443`)).status).toBe(403)
    expect((await tunnel('[::1]:443')).status).toBe(403)
    expect((await tunnel('api.example.com')).status).toBe(403)
    expect(dialed).toEqual([])
    expect(decisions).toContain('price-model: egress refused other.example.com:443: this host is not in the service\'s declaration')
  })

  it('refuses a declared host whose DNS answers a private, loopback or metadata address', async () => {
    dialed.length = 0
    const rebind = await tunnel('rebind.example.com:443')
    expect(rebind.status).toBe(403)
    expect(rebind.text).toContain('This host has an address inside a private network')
    expect((await tunnel('mixed.example.com:443')).status).toBe(403)
    expect((await tunnel('metadata.example.com:443')).status).toBe(403)
    expect(dialed).toEqual([])
  })

  it('answers 502 for a host that is not found', async () => {
    expect((await tunnel('gone.example.com:443')).status).toBe(502)
    expect((await tunnel('empty.example.com:443')).status).toBe(502)
  })

  it('takes only a running service\'s own token', async () => {
    const none = await ask('CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n')
    expect(none.status).toBe(407)
    expect(none.text).toContain('Proxy-Authenticate: Basic')
    expect((await tunnel('api.example.com:443', basic('price-model', 'x'.repeat(48)))).status).toBe(407)
    expect((await tunnel('api.example.com:443', basic('other', token))).status).toBe(407)
    expect((await tunnel('api.example.com:443', 'Basic %%%')).status).toBe(407)
  })

  it('refuses plain HTTP through it', async () => {
    const plain = await ask(`GET http://api.example.com/ HTTP/1.1\r\nHost: api.example.com\r\nProxy-Authorization: ${basic('price-model', token)}\r\n\r\n`)
    expect(plain.status).toBe(403)
    expect(plain.text).toContain('Only HTTPS goes out')
  })
})

describe('isInternalAddress (as SHADE\'s kernel/internal-networks.ts)', () => {
  it('knows every address that is not the public internet, in IPv4 and IPv6, mapped forms included', () => {
    const inside = [
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.100.100.200', '0.0.0.0',
      '192.0.0.192', '198.18.0.1', '224.0.0.1', '239.255.255.250', '255.255.255.255', '240.0.0.1',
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
