# shade-host

A host for a SHADE instance's own services: the client's code in any language, as containers, approved and watched
from SHADE's admin (SHADE's decision 0024). One host serves one instance, so one client's code never shares a host
with another's. SHADE never needs it: an instance without a host runs as before.

**Pre-release.** This repository is being built in steps (SHADE's docs: *Project → Plans → shade-host plan*):

| Step | What | State |
| --- | --- | --- |
| H1 | The repository, its image and CI; the service declaration (`service.json`) and the host's API with its token | built |
| H2 | SHADE's side: services in the admin, approved like plugins, a token per service | to do |
| H3 | Running services: the image scanned, limits, a network each, gVisor for untrusted ones | to do |
| H4 | Oversight: outgoing calls through an egress proxy, logs and metrics | to do |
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

| Setting | Meaning |
| --- | --- |
| `SHADE_HOST_TOKEN` | The token its SHADE instance sends (`Authorization: Bearer …`), at least 32 characters. Required. |
| `SHADE_HOST_PORT` | Where it listens; 8090 by default. |
| `SHADE_API_URL` | The SHADE instance it serves (used from step H2). |

Its API: `GET /health` (no token), and `POST /v1/services/check`, which checks a declaration and answers its normal
form or each problem in a line. `pnpm typecheck`, `pnpm test` and `pnpm build` check it; CI also builds the image and
scans it with Trivy.

## Licence

Apache License 2.0 (`LICENSE`). The SHADE name and brand stay RG Digital's (`TRADEMARKS.md`).
