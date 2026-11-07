import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ServiceDeclaration } from '../src/declaration.js'
import { dockerCli } from '../src/runtime.js'
import { containerName, networkName } from '../src/names.js'
import { ServiceManager } from '../src/services.js'
import { Store } from '../src/store.js'

/*
 * The real Docker on this machine: skipped unless SHADE_SERVICES_DOCKER_TESTS=1. It pulls busybox and Trivy, scans
 * busybox, runs it confined and checks what Docker made. Busybox's shell ends at once, so it also restarts.
 * With SHADE_SERVICES_ECHO_IMAGE (the example service, pushed and pinned: `<registry>/echo@sha256:…`), it also runs
 * the echo service and checks that its token reached it without being on any command line.
 */
const enabled = process.env.SHADE_SERVICES_DOCKER_TESTS === '1'
const echoImage = process.env.SHADE_SERVICES_ECHO_IMAGE
const docker = dockerCli()
const name = `it-${Date.now().toString(36)}`

describe.skipIf(!enabled)('with the real Docker', () => {
  afterAll(async () => {
    await docker.docker(['rm', '--force', containerName(name)])
    await docker.docker(['network', 'rm', networkName(name)])
  })

  it('pulls, scans and runs a service confined, and restarts it when it stops', async () => {
    const store = await Store.open(await mkdtemp(join(tmpdir(), 'shade-services-it-')))
    const manager = new ServiceManager({ runtime: docker, store, gvisor: 'off', storageLimit: 'off', maxRestarts: 2, egressPort: 3128, apiUrl: 'http://shade-api:3000' })
    await manager.register(ServiceDeclaration.parse({
      name,
      description: 'An integration test',
      image: 'busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
      limits: { cpus: 0.5, memoryMb: 64, diskMb: 16, pids: 32 }
    }), true)
    await manager.start(name, `shd_${'d'.repeat(40)}`)
    const deadline = Date.now() + 9 * 60_000
    while (['pulling', 'scanning'].includes(manager.view(name).status) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500))
    expect(manager.view(name)).not.toMatchObject({ status: 'failed' })

    const inspected = await docker.docker(['inspect', '--format', '{{json .}}', containerName(name)])
    const container = JSON.parse(inspected.stdout) as { HostConfig: Record<string, unknown>, Config: { Labels: Record<string, string> } }
    expect(container.HostConfig).toMatchObject({
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      Privileged: false,
      NetworkMode: networkName(name),
      NanoCpus: 500_000_000,
      Memory: 64 * 1024 * 1024,
      PidsLimit: 32,
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=16m' }
    })
    expect(container.HostConfig.Binds ?? []).toEqual([])
    expect(container.Config.Labels['shade-services.service']).toBe(name)
    expect((await docker.docker(['network', 'inspect', '--format', '{{.Internal}}', networkName(name)])).stdout.trim()).toBe('true')

    const restarted = Date.now() + 30_000
    while (manager.view(name).restarts < 1 && Date.now() < restarted) await new Promise(resolve => setTimeout(resolve, 200))
    expect(manager.view(name).restarts).toBeGreaterThanOrEqual(1)
    await manager.stop(name)
    manager.close()
  }, 10 * 60_000)

  it.skipIf(!echoImage)('gives the echo service its SHADE token and address, never on a command line', async () => {
    const echo = `${name}-echo`
    const token = `shd_${'e'.repeat(40)}`
    const store = await Store.open(await mkdtemp(join(tmpdir(), 'shade-services-it-')))
    const manager = new ServiceManager({ runtime: docker, store, gvisor: 'off', storageLimit: 'off', maxRestarts: 2, egressPort: 3128, apiUrl: 'http://shade-api:3000/' })
    try {
      await manager.register(ServiceDeclaration.parse({
        name: echo,
        description: 'The echo example',
        image: echoImage,
        limits: { cpus: 0.25, memoryMb: 128, diskMb: 16, pids: 32 },
        ports: [8080]
      }), true)
      await manager.start(echo, token)
      const deadline = Date.now() + 9 * 60_000
      while (['pulling', 'scanning'].includes(manager.view(echo).status) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 500))
      expect(manager.view(echo)).toMatchObject({ status: 'running' })
      const inspected = JSON.parse((await docker.docker(['inspect', '--format', '{{json .}}', containerName(echo)])).stdout) as { Args: string[], Path: string, Config: { Env: string[], Cmd: string[] } }
      expect(inspected.Config.Env).toContain(`SHADE_TOKEN=${token}`)
      expect(inspected.Config.Env).toContain('SHADE_API_URL=http://shade-api:3000')
      expect(JSON.stringify([inspected.Path, inspected.Args, inspected.Config.Cmd])).not.toContain(token)
      expect(JSON.stringify(manager.list())).not.toContain(token)
      expect((await manager.logs(echo, 20)).join(' ')).toContain('echo listening on 8080')
    } finally {
      await manager.remove(echo).catch(() => {})
      manager.close()
    }
  }, 10 * 60_000)
})
