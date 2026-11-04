# shade-host

A host for a SHADE instance's own services: the client's code in any language, as containers, approved and watched
from SHADE's admin (SHADE's decision 0024). One host serves one instance, so one client's code never shares a host
with another's. SHADE never needs it: an instance without a host runs as before.

**Pre-release.** This repository is being built in steps (SHADE's docs: *Project → Plans → shade-host plan*):

| Step | What | State |
| --- | --- | --- |
| H1 | The repository, its image and CI; the service declaration (`service.json`) and the host's API with its token | built |
| H2 | SHADE's side: services in the admin, approved like plugins, a token per service | to do |
| H3 | Running services: the image scanned, limits, a network each, gVisor for untrusted ones | built |
| H4 | Oversight: outgoing calls through an egress proxy, logs and metrics | built |
| H5 | SHADE calling a service; personal data found, exported and erased | to do |
| H6 | A rehearsal beside a test instance, and the first release | to do |

## A service's declaration

```json
{
  "name": "price-model",
  "description": "Predicts prices",
  "image": "ghcr.io/acme/price-model@sha256:<64 hex digits>",
  "limits": { "cpus": 1, "memoryMb": 512, "diskMb": 1024, "pids": 256 },
  "ports": [8080],
  "capabilities": {
    "network": { "hosts": ["api.example.com"] },
    "uses": ["collections.products.read"]
  }
}
```

The image is pinned by its digest, so what an admin approved is exactly what runs. The capabilities use the words of
SHADE's capabilities declaration: the public hosts it calls, the SHADE actions its token may perform, and the personal
data it keeps (`personalData: { purpose, kept }`).

## Running it

```sh
pnpm install
SHADE_HOST_TOKEN=<at least 32 characters> pnpm dev
```

The host drives Docker with the `docker` command, as Coolify does. It is the one component that holds the Docker
socket; no service ever gets it. Its image carries the `docker` command; give the container the socket and the
socket's group:

```sh
docker run -d --name shade-host   -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)"   -v shade-host-data:/data -e SHADE_HOST_TOKEN=… -e SHADE_HOST_CONTAINER=shade-host   ghcr.io/shadehq-dev/shade-host
```

| Setting | Meaning |
| --- | --- |
| `SHADE_HOST_TOKEN` | The token its SHADE instance sends (`Authorization: Bearer …`), at least 32 characters. Required. |
| `SHADE_HOST_PORT` | Where it listens; 8090 by default. |
| `SHADE_API_URL` | The SHADE instance it serves (used from step H2). |
| `SHADE_HOST_DATA` | The folder for its state (`state.json`); `./data` by default, `/data` in the image. |
| `SHADE_HOST_GVISOR` | `on` (default): untrusted services run under gVisor (`runsc`), and never start where Docker lacks it. `off`: in plain containers, for development only. |
| `SHADE_HOST_STORAGE_LIMIT` | `auto` (default): a disk limit on the container's layer where the storage driver allows one (btrfs, zfs, devicemapper, overlay2 on xfs). `on` or `off` to choose. |
| `SHADE_HOST_MAX_RESTARTS` | Restarts in a row before a service is marked failed; 10 by default. |
| `SHADE_HOST_KEEP_DAYS` | How many days of each service's logs and metrics are kept; 14 by default. |
| `SHADE_HOST_EGRESS_PORT` | Where the egress proxy listens; 3128 by default. |
| `SHADE_HOST_CONTAINER` | The host's own container. The host joins each service's network with it, as `shade-egress`, so the service reaches the egress proxy. Unset (the host outside a container): the network's gateway, where Docker gives an internal network one. |
| `SHADE_HOST_DOCKER` | The `docker` command to run; `docker` by default. |

## Its API

Every `/v1` route needs the token. `GET /health` needs none.

| Route | What it does |
| --- | --- |
| `POST /v1/services/check` | Checks a declaration: its normal form, or each problem in a line. Nothing runs. |
| `POST /v1/services` | Registers an approved declaration: `{ declaration, trusted }`. SHADE sends it once an admin approved it. |
| `GET /v1/services`, `GET /v1/services/:name` | The services and their status: `pulling`, `scanning`, `running`, `restarting`, `failed` or `stopped`, with the error and the scan's findings when it failed. |
| `POST /v1/services/:name/start` | Starts it (202): the rest goes on while SHADE follows the status. |
| `POST /v1/services/:name/stop` | Stops it. Its container stays, so its logs can still be read. |
| `GET /v1/services/:name/logs?lines=N&since=…` | The last lines kept (200 by default, at most 5000): its output and the host's own lines about it (starts, failures, egress decisions). |
| `GET /v1/services/:name/metrics?since=…` | Its `docker stats` samples from that time on (the last day by default): CPU, memory, processes, network and disk traffic. |

## How a service runs

1. The image is pulled by its digest, and the host checks Docker holds exactly that digest.
2. Trivy scans it (`aquasec/trivy:0.65.0`, pinned by digest), run as a container that gets the image on its input,
   never the Docker socket. A high or critical finding with a fix refuses the start, with the findings.
3. It runs with every capability dropped, `no-new-privileges`, a read-only root with a `/tmp` of its disk limit, its
   CPU, memory and process limits, and a network of its own (`shade-svc-<name>`, internal: no way out). Never
   privileged, never a mount, never a published port. Everything carries the label `shade-host.service=<name>`.
4. An untrusted service (`trusted: false`) runs under gVisor (`--runtime runsc`).
5. When it stops on its own it starts again after 1 s, doubling to 5 min, with jitter. After too many restarts in a
   row it is marked failed. A run longer than 5 minutes counts as steady and the count starts again.

When the host restarts, it follows what still runs and starts again what should run.

## Oversight

**Outgoing calls.** A service's network is internal, so its only way out is the host's egress proxy. The service
gets `HTTPS_PROXY` (and `HTTP_PROXY`) with its name and a token of its own; most HTTP clients read it. The proxy
follows the rules of SHADE's `kernel/outbound.ts`:
- only the hosts in the declaration's `capabilities.network.hosts`, over port 443, through `CONNECT`; plain HTTP, other
  ports and addresses are refused;
- the name is resolved once, and every address it gives must be public (SHADE's `internal-networks.ts`, ported to
  `src/networks.ts`): no private, loopback, link-local (cloud metadata), carrier-grade NAT, unique-local, multicast or
  reserved address, in IPv4 or IPv6;
- the tunnel goes to the address that was checked, so DNS rebinding cannot swap it. TLS stays end to end;
- a redirect to another host is a new `CONNECT`, checked like the first.
Each decision goes in the service's log.

**Logs and metrics.** Every half minute the host copies each service's new log lines and a `docker stats` sample into
day files under the data folder (`logs/<service>/`, `metrics/<service>/`). Days older than `SHADE_HOST_KEEP_DAYS` are
removed.

`pnpm typecheck`, `pnpm test` and `pnpm build` check it; the tests use a fake Docker. With Docker on the machine,
`SHADE_HOST_DOCKER_TESTS=1 pnpm test` also runs a real service. CI also builds the image and scans it with Trivy.

## Licence

Apache License 2.0 (`LICENSE`). The SHADE name and brand stay RG Digital's (`TRADEMARKS.md`).
