import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ServiceDeclaration } from './declaration.js'
import { dockerCli } from './runtime.js'
import { containerName, networkName, ServiceManager } from './services.js'
import { Store } from './store.js'

/*
 * The real Docker on this machine: skipped unless SHADE_HOST_DOCKER_TESTS=1. It pulls busybox and Trivy, scans
 * busybox, runs it confined and checks what Docker made. Busybox's shell ends at once, so it also restarts.
 */
const enabled = process.env.SHADE_HOST_DOCKER_TESTS === '1'
const docker = dockerCli()
const name = `it-${Date.now().toString(36)}`

describe.skipIf(!enabled)('with the real Docker', () => {
  afterAll(async () => {
    await docker.docker(['rm', '--force', containerName(name)])
    await docker.docker(['network', 'rm', networkName(name)])
  })

  it('pulls, scans and runs a service confined, and restarts it when it stops', async () => {
    const store = await Store.open(await mkdtemp(join(tmpdir(), 'shade-host-it-')))
    const manager = new ServiceManager({ runtime: docker, store, gvisor: 'off', storageLimit: 'off', maxRestarts: 2 })
    await manager.register(ServiceDeclaration.parse({
      name,
      description: 'An integration test',
      image: 'busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec',
      limits: { cpus: 0.5, memoryMb: 64, diskMb: 16, pids: 32 }
    }), true)
    await manager.start(name)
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
    expect(container.Config.Labels['shade-host.service']).toBe(name)
    expect((await docker.docker(['network', 'inspect', '--format', '{{.Internal}}', networkName(name)])).stdout.trim()).toBe('true')

    const restarted = Date.now() + 30_000
    while (manager.view(name).restarts < 1 && Date.now() < restarted) await new Promise(resolve => setTimeout(resolve, 200))
    expect(manager.view(name).restarts).toBeGreaterThanOrEqual(1)
    await manager.stop(name)
    manager.close()
  }, 10 * 60_000)
})
