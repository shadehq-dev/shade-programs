import { describe, expect, it } from 'vitest'
import { assertConfined, PROGRAM_USER, runArgs } from '../src/confinement.js'
import { ProgramDeclaration } from '../src/declaration.js'
import { IMAGE as image } from './testing/docker.js'

const declaration = ProgramDeclaration.parse({
  name: 'price-model',
  description: 'Predicts prices',
  image,
  limits: { cpus: 1.5, memoryMb: 512, diskMb: 1024, pids: 128 },
  capabilities: { network: { hosts: ['api.example.com'] } }
})

describe('the confinement check', () => {
  it('never lets a program have privileges, the socket, mounts, published ports, another runtime or another network', () => {
    const args = runArgs(declaration, { storageLimit: false })
    expect(() => assertConfined(args)).not.toThrow()
    const withExtra = (...extra: string[]) => () => assertConfined([...args.slice(0, -1), ...extra, image])
    expect(withExtra('--privileged')).toThrow('--privileged')
    expect(withExtra('--cap-add', 'NET_ADMIN')).toThrow('--cap-add')
    expect(withExtra('--volume', '/var/run/docker.sock:/var/run/docker.sock')).toThrow()
    expect(withExtra('--mount', 'type=bind,src=/,dst=/host')).toThrow('--mount')
    expect(withExtra('--publish', '8080:8080')).toThrow('--publish')
    expect(withExtra('--pid=host')).toThrow('--pid')
    expect(withExtra('--security-opt', 'seccomp=unconfined')).toThrow('seccomp=unconfined')
    expect(withExtra('--runtime', 'runc')).toThrow('--runtime')
    expect(withExtra('--runtime', 'runsc')).toThrow('--runtime')
    expect(withExtra('--security-opt=seccomp=unconfined')).toThrow('--security-opt')
    expect(withExtra('--runtime=runc')).toThrow('--runtime')
    expect(withExtra('-v/:/host')).toThrow('-v')
    expect(withExtra('-p8080:8080')).toThrow('-p')
    expect(withExtra('--volumes-from', 'other')).toThrow('--volumes-from')
    expect(withExtra('--network', 'shade-prog-other')).toThrow('its own network')
    expect(withExtra('--cap-add=SYS_ADMIN')).toThrow('--cap-add')
    expect(() => assertConfined(args.map(arg => (arg === 'shade-prog-price-model' ? 'host' : arg)))).toThrow('its own network')
  })

  it('runs every program as a non-root user, and refuses any other', () => {
    const args = runArgs(declaration, { storageLimit: false })
    expect(args).toContain('--user')
    expect(args[args.indexOf('--user')! + 1]).toBe(PROGRAM_USER)
    expect(PROGRAM_USER).not.toMatch(/^(0|root)/)
    const withExtra = (...extra: string[]) => () => assertConfined([...args.slice(0, -1), ...extra, image])
    expect(withExtra('--user', '0:0')).toThrow('--user 0:0')
    expect(withExtra('--user=root')).toThrow('--user root')
    expect(withExtra('--user', '1000:1000')).toThrow('--user 1000:1000')
  })

  it('refuses a short flag joined to more, and logging, a cidfile or an env file other than its own', () => {
    const args = runArgs(declaration, { storageLimit: true, env: ['SHADE_TOKEN'] })
    expect(() => assertConfined(args)).not.toThrow()
    const withExtra = (...extra: string[]) => () => assertConfined([...args.slice(0, -1), ...extra, image])
    expect(withExtra('-dP')).toThrow('-d joined to more')
    expect(withExtra('-tv/:/host')).toThrow('-t joined to more')
    expect(withExtra('--log-driver', 'json-file')).toThrow('--log-driver json-file')
    expect(withExtra('--log-driver=syslog')).toThrow('--log-driver syslog')
    expect(withExtra('--log-opt', 'max-size=10g')).toThrow('--log-opt max-size=10g')
    expect(withExtra('--log-opt=max-file=1000')).toThrow('--log-opt max-file=1000')
    expect(withExtra('--log-opt', 'max-size=10m')).not.toThrow()
    expect(withExtra('--cidfile', '/tmp/id')).toThrow('--cidfile')
    expect(withExtra('--cidfile=/tmp/id')).toThrow('--cidfile')
    expect(withExtra('--env-file', '/etc/shadow')).toThrow('--env-file')
    expect(withExtra('--env-file=/etc/shadow')).toThrow('--env-file')
  })
})
