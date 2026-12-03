import { describe, expect, it } from 'vitest'
import { assertConfined, runArgs } from '../src/confinement.js'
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
})
