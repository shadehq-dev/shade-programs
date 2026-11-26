# shade-programs

shade-programs runs a business's own programs beside its SHADE instance. A program is the business's own code, in any
language, packed as a container image: a price model, an import job, a small service a plugin calls. An admin adds it in
SHADE's admin, reviews what it asks for and approves it, like a plugin; shade-programs then pulls the image, scans it,
runs it with tight limits and keeps its logs and metrics, which the admin reads in SHADE.

One shade-programs serves one SHADE instance, so one business's code never shares it with another's. SHADE never needs
it: an instance without it runs as before, with no Programs to run. Below, *the host* means shade-programs.

## What it needs

- **Docker.** shade-programs drives Docker with the `docker` command and is the one container that holds the Docker
  socket; no program ever gets it.
- **gVisor (`runsc`), for untrusted programs.** A program an admin approves as untrusted runs under gVisor, and by
  default never starts where Docker lacks it. Trusted programs run in ordinary containers. Docker Desktop works
  without `runsc`: trusted programs run there as they would on a server, and with `SHADE_PROGRAMS_GVISOR=off`
  untrusted ones run in plain containers too, which is for development only.
- **A SHADE instance** that it can reach and that can reach it, usually on the same Docker network.

## Deploying it

Make a token both sides share, at least 32 characters (`openssl rand -hex 32`), and run the image beside the instance,
on its network, with the Docker socket and the socket's group:

```sh
docker run -d --name shade-programs --restart unless-stopped --network <the instance's network> \
  -v /var/run/docker.sock:/var/run/docker.sock --group-add "$(stat -c %g /var/run/docker.sock)" \
  -v shade-programs-data:/data \
  -e SHADE_PROGRAMS_TOKEN=<the token> \
  -e SHADE_API_URL=http://<the instance's API container>:3000 \
  -e SHADE_PROGRAMS_CONTAINER=shade-programs \
  ghcr.io/shadehq-dev/shade-programs:<version>
```

No port needs publishing: the instance reaches it on the shared network. On Coolify, add it as a Docker Compose
resource with the same settings, and set `SHADE_PROGRAMS_CONTAINER` to the name Coolify gives the container.

Its logs then say `egress proxy on 3128` and `listening on 8090`, and `GET /health` answers `{ "ok": true }`. A start
with a wrong or missing setting stops with the setting's name.

## Connecting SHADE

In the SHADE instance's environment (its `admin`, `public` and `worker` containers), set both of these and redeploy it:

```
SHADE_PROGRAMS_URL=http://shade-programs:8090
SHADE_PROGRAMS_TOKEN=<the same token as shade-programs'>
```

They go together: with only one of them the instance refuses to start. **Programs** in SHADE's admin then lists the
programs, and a wrong token shows there as refused. From there an admin adds a program by pasting its declaration
(below), approves it and starts it; every start gives the program a new token on SHADE's API.

## Stopping and starting it

`docker stop shade-programs` stops shade-programs itself, not the programs: their containers go on running. When it
starts again it picks them up, follows what still runs and starts again what should run. Updating shade-programs to a
new image is therefore a stop and a start, with no break for the programs. To stop a program, stop it from SHADE's
admin.

## A program's declaration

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
data it keeps (`personalData: { purpose, kept }`, `kept` being `person` for data kept by email address or `user` for
data kept by SHADE's user account ids). A program that keeps personal data serves at least one port: SHADE finds and
erases that data through it (below).

## Settings

| Setting | Meaning |
| --- | --- |
| `SHADE_PROGRAMS_TOKEN` | The token its SHADE instance sends (`Authorization: Bearer …`), at least 32 characters. Required. |
| `SHADE_PROGRAMS_PORT` | Where it listens; 8090 by default. |
| `SHADE_API_URL` | The SHADE instance it serves, as its programs reach it: an http or https address, on Coolify usually the instance's internal one (`http://<api container>:3000`). Required. Each program gets it as `SHADE_API_URL`, and its origin is the one place the egress proxy lets a program reach even when it is private or plain http. |
| `SHADE_PROGRAMS_DATA` | The folder for its state (`state.json`); `./data` by default, `/data` in the image. |
| `SHADE_PROGRAMS_GVISOR` | `on` (default): untrusted programs run under gVisor (`runsc`), and never start where Docker lacks it. `off`: in plain containers, for development only. |
| `SHADE_PROGRAMS_STORAGE_LIMIT` | `auto` (default): a disk limit on the container's layer where the storage driver allows one (btrfs, zfs, devicemapper, overlay2 on xfs). `on` or `off` to choose. |
| `SHADE_PROGRAMS_MAX_RESTARTS` | Restarts in a row before a program is marked failed; 10 by default. |
| `SHADE_PROGRAMS_KEEP_DAYS` | How many days of each program's logs and metrics are kept; 14 by default. |
| `SHADE_PROGRAMS_EGRESS_PORT` | Where the egress proxy listens; 3128 by default. |
| `SHADE_PROGRAMS_CONTAINER` | The host's own container. The host joins each program's network with it, as `shade-egress`, so the program reaches the egress proxy. Unset (the host outside a container): the network's gateway, where Docker gives an internal network one. |
| `SHADE_PROGRAMS_DOCKER` | The `docker` command to run; `docker` by default. |

## Its API

Every `/v1` route needs the token. `GET /health` needs none.

| Route | What it does |
| --- | --- |
| `POST /v1/programs/check` | Checks a declaration: its normal form, or each problem in a line. Nothing runs. |
| `POST /v1/programs` | Registers an approved declaration: `{ declaration, trusted }`. SHADE sends it once an admin approved it. |
| `GET /v1/programs`, `GET /v1/programs/:name` | The programs and their status: `pulling`, `scanning`, `running`, `restarting`, `failed` or `stopped`, with the error and the scan's findings when it failed. |
| `POST /v1/programs/:name/start` | Starts it (202) with `{ "token": "…" }`, the program's token on SHADE's API, which SHADE issues fresh on every start: the rest goes on while SHADE follows the status. Without a token it is 422. |
| `POST /v1/programs/:name/stop` | Stops it. Its container stays, so its logs can still be read. |
| `GET /v1/programs/:name/logs?lines=N&since=…` | The last lines kept (200 by default, at most 5000): its output and the host's own lines about it (starts, failures, egress decisions). |
| `GET /v1/programs/:name/metrics?since=…` | Its `docker stats` samples from that time on (the last day by default): CPU, memory, processes, network and disk traffic. |
| `DELETE /v1/programs/:name` | Takes a program off the host (SHADE revoked it): stops it, removes its container and network, and forgets it. Its kept logs and metrics stay for their period. |
| `POST /v1/programs/:name/call` | Calls a running program for SHADE (below): `{ method, path, port?, headers?, body?, timeoutMs? }`, answered with `{ status, headers, body }`. |
| `POST /v1/programs/:name/personal-data/find`, `…/erase` | Asks a program that keeps personal data what it keeps about one person, or to erase it: `{ email }` or `{ userIds }` (below). |

## How a program runs

1. The image is pulled by its digest, and the host checks Docker holds exactly that digest.
2. Trivy scans it (`aquasec/trivy:0.76.2`, pinned by digest), run as a container that gets the image on its input,
   never the Docker socket. A high or critical finding with a fix refuses the start, with the findings.
3. It runs with every capability dropped, `no-new-privileges`, a read-only root with a `/tmp` of its disk limit, its
   CPU, memory and process limits, and a network of its own (`shade-prog-<name>`, internal: no way out). Never
   privileged, never a mount, never a published port. Everything carries the label `shade-programs.program=<name>`.
4. An untrusted program (`trusted: false`) runs under gVisor (`--runtime runsc`).
5. It gets these variables: `SHADE_API_URL` (the host's, without a trailing slash), `SHADE_TOKEN` (its token on
   SHADE's API, from its last start) and `HTTPS_PROXY`, `HTTP_PROXY` (and lowercase) with its name and egress token.
   They hold secrets, so they never go on a command line: the container gets `--env NAME` without a value, and the
   value is in the `docker` command's own environment. The host keeps the token in its state (`state.json`, mode
   0600, in a folder of mode 0700), so a restart of the program or of the host keeps using it; it never logs it and
   no route answers it.
6. When it stops on its own it starts again after 1 s, doubling to 5 min, with jitter. After too many restarts in a
   row it is marked failed. A run longer than 5 minutes counts as steady and the count starts again.

When the host restarts, it follows what still runs and starts again what should run.

## Oversight

**Outgoing calls.** A program's network is internal, so its only way out is the host's egress proxy. The program
gets `HTTPS_PROXY` (and `HTTP_PROXY`) with its name and a token of its own; most HTTP clients read it. The proxy
follows the rules of SHADE's `kernel/outbound.ts`:
- only the hosts in the declaration's `capabilities.network.hosts`, over port 443, through `CONNECT`; plain HTTP, other
  ports and addresses are refused;
- the name is resolved once, and every address it gives must be public (SHADE's `internal-networks.ts`, ported to
  `src/networks.ts`): no private, loopback, link-local (cloud metadata), carrier-grade NAT, unique-local, multicast or
  reserved address, in IPv4 or IPv6;
- the tunnel goes to the address that was checked, so DNS rebinding cannot swap it. TLS stays end to end;
- a redirect to another host is a new `CONNECT`, checked like the first;
- one exception: the program's own SHADE instance, the origin of the host's `SHADE_API_URL`. A `CONNECT` to exactly
  its host and port is allowed even when its address is private and its port is not 443, and when that origin is
  plain http, a plain HTTP request to exactly that origin (`GET http://shade-api:3000/api/v1/… HTTP/1.1`, as clients
  send through `HTTP_PROXY`) is forwarded, without the proxy's headers, never following a redirect. The program still
  needs its own proxy token, and what it may do there is what its `SHADE_TOKEN` may. Nothing else is loosened.
Each decision goes in the program's log, with the method, the origin and the path, never the query.

**Calls from SHADE.** SHADE never calls a program by its address: it asks the host (`POST /v1/programs/:name/call`),
for plugins and for its own code alike. The host forwards the call only to a running program, on a port its
declaration lists (its first by default), at the address its container has on its own network, as Docker gives it:
never anywhere else.
- `method` is `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`; `path` is a path on the program (`/predict?x=1`):
  never a scheme or a host, `.` or `..`, a backslash or a fragment, and never under `/.well-known/shade/`, which is the
  host's own, however it is spelled.
- `headers` only from `accept`, `accept-language`, `content-type`, `if-match`, `if-modified-since` and `if-none-match`;
  `body` as base64, at most 1 MB.
- `timeoutMs` 10 seconds by default, 60 at most. A redirect is answered as it is, never followed. The answer is at most
  5 MB, `body` as base64, with only its `cache-control`, `content-language`, `content-type`, `etag`, `last-modified`
  and `location` headers.
- A program that is not running is 409; one that cannot be reached or answers too much is 502; one too slow is 504.
- Each call goes in the program's log: its method, its path without the query, the status and the time it took.

**Personal data.** A program that declares `personalData` answers two fixed paths on its first port, which the host
calls for SHADE when an admin finds or erases what is kept about a person, or a user downloads their own data
(SHADE's decision 0017). The person is `{ "email": "…" }` for a program that keeps data by address (`kept: person`),
or `{ "userIds": ["…"] }`, the ids of that person's user accounts, for one that keeps it by account (`kept: user`):
- `POST /.well-known/shade/personal-data/find` answers `{ "records": [...] }`: everything it keeps about them, as
  SHADE shows and exports it (at most 10,000 records);
- `POST /.well-known/shade/personal-data/erase` deletes it and answers `{ "deleted": <count> }`.
Anything else is refused as 502. A program that keeps nothing personal keeps nothing that must survive a restart: its
root is read-only and its `/tmp` goes with its container.

**Logs and metrics.** Every half minute the host copies each program's new log lines and a `docker stats` sample into
day files under the data folder (`logs/<program>/`, `metrics/<program>/`). Days older than `SHADE_PROGRAMS_KEEP_DAYS`
are removed.

**The host's own API on the programs' networks.** With `SHADE_PROGRAMS_CONTAINER`, the host's container joins each
program's network (as `shade-egress`), so a program can reach the host's API port as well as its egress port. Every
`/v1` route still needs `SHADE_PROGRAMS_TOKEN`, which no program gets, so a program can call `/health` there and nothing
else.

On a machine without Docker's bridge networks in reach (Docker Desktop on macOS or Windows), the host reaches a
program's address only when it runs in a container itself, with `SHADE_PROGRAMS_CONTAINER` set.

## An example program

`examples/echo-program/` is a small program for trying the host out, on Node's standard library only: its
`program.json`, a `Dockerfile` on a pinned base, and `server.js`. It answers calls (`/echo`), reads SHADE's content API
with the token the host gives it (`/shade`), makes an outgoing call through the egress proxy (`/outbound`), and keeps
notes about people in memory that SHADE finds and erases through the personal data convention. Its README says how to
build, push and pin it.

## Developing it

```sh
pnpm install
SHADE_PROGRAMS_TOKEN=<at least 32 characters> SHADE_API_URL=http://localhost:3000 pnpm dev
```

`pnpm typecheck`, `pnpm test` and `pnpm build` check it; the tests use a fake Docker. With Docker on the machine,
`SHADE_PROGRAMS_DOCKER_TESTS=1 pnpm test` also runs a real program, and with
`SHADE_PROGRAMS_ECHO_IMAGE=<registry>/echo@sha256:…` the example program too. CI also builds the host's image and the example's and scans them with Trivy.

## Releasing

A release is a tag `v<version>` matching `package.json`'s version, pushed by hand (`git tag v0.1.0 && git push origin
v0.1.0`). The `Release` workflow then typechecks and tests the code, builds the image once, scans it with Trivy and
pushes it to `ghcr.io/shadehq-dev/shade-programs:<version>`; its run's summary names the pushed digest. Only a tag
starts it.

## Licence

Apache License 2.0 (`LICENSE`). RG Digital made the SHADE name and logo (`TRADEMARKS.md`).
