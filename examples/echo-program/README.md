# echo: a test program for shade-services

A small program for trying the host out beside a test instance (SHADE's shade-services plan, step H6). One file on
Node's standard library (`server.js`), no dependencies, a `Dockerfile` on a pinned base, and its declaration (`program.json`).

| Route | What it does |
| --- | --- |
| `GET /health` | `{ "ok": true }` |
| `GET /echo`, `POST /echo` | The method, path, query and body it was sent: a call from SHADE through the host. |
| `GET /shade` | Reads `GET $SHADE_API_URL/api/v1/content/site` with `Authorization: Bearer $SHADE_TOKEN`, through the host's egress proxy, and answers the status and the answer's keys (never the token). |
| `GET /outbound?host=example.com` | One https call to that host through the egress proxy, and its status. `example.com` is declared and goes out; any other host is refused by the proxy (`refusedByProxy: true`, 403), and the host logs the refusal. |
| `POST /notes` | Keeps a note about a person, `{ "email", "text" }`. In memory only: a restart forgets it. |
| `POST /.well-known/shade/personal-data/find` | `{ "email" }` → `{ "records": [...] }`: the notes about that person. |
| `POST /.well-known/shade/personal-data/erase` | `{ "email" }` → `{ "deleted": <count> }`. |

It writes one line per request: the method, the path without its query, the status and the time, never a token, a
body or an email address.

## Build, push and pin it

```sh
cd examples/echo-program
docker build -t <registry>/<owner>/echo:test .
docker push <registry>/<owner>/echo:test
# The digest the registry gave it: what the declaration pins.
docker inspect --format '{{index .RepoDigests 0}}' <registry>/<owner>/echo:test
```

Put the answer, `<registry>/<owner>/echo@sha256:<64 hex digits>`, in `program.json`'s `image`, replacing
`registry.example.org/acme/echo@sha256:<digest>`. The placeholder is not a valid declaration on purpose: SHADE and the
host refuse it until it is replaced. The host pulls the image itself, so the registry must be one the host's Docker
can pull from (logged in with `docker login` on that machine for a private one).

Then paste `program.json` on SHADE's Programs screen, approve and start it. With `uses: ["content.read"]` its token
reads the content API; with `personalData` (`kept: person`) it takes part in SHADE's Personal data screen.
