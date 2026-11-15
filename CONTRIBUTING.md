# Contributing to shade-services

Thanks for helping. shade-services is the host for a SHADE instance's own programs: a separate project beside SHADE, not
a plugin. What it does and how to run it is in the [README](README.md).

## Issues

Please open an issue for a bug, a question about how something works, or an idea. For a bug, the steps to reproduce
it, the version or commit you used, and the Docker version on the machine help most. Search the existing issues
first.

A change to SHADE itself (its admin's programs screens, the tokens it issues) belongs in
[`shadehq-dev/shade`](https://github.com/shadehq-dev/shade).

## Pull requests

Pull requests are welcome. For a larger change, open an issue first, so we can agree on the approach before you put
time into it. The host's design is in SHADE's decision 0002 point 14 (`docs/decisions/` in `shadehq-dev/shade`): read it before
proposing a change of direction.

### Sign off your commits

Every commit in a pull request carries a sign-off under the [Developer Certificate of Origin](https://developercertificate.org/)
(DCO). With it you state that you wrote the change, or otherwise have the right to submit it under this repository's
licence (Apache-2.0). There is no contributor agreement to sign.

Sign off with `-s`:

```sh
git commit -s -m "Refuse a port the declaration does not list"
```

Git adds a line with the name and email of your Git configuration:

```
Signed-off-by: Your Name <you@example.com>
```

Use your real name. Forgot it on earlier commits? `git rebase --signoff main` adds it to every commit of your branch.

### Run the checks

CI does not run on pull requests yet, so run the checks yourself before you open one (Node 26 or later and pnpm):

```sh
pnpm install
pnpm typecheck
pnpm test         # the tests use a fake Docker
pnpm build
```

With Docker on the machine, `SHADE_PROGRAMS_DOCKER_TESTS=1 pnpm test` also runs a real program. Run it for a change to
how programs are started, limited or networked.

### How a change is put together

- One pull request does one thing, with its tests.
- The working rules are in [AGENTS.md](AGENTS.md) and [engineering-principles.md](engineering-principles.md).
- A change to what the host does or how it is set up updates the README in the same pull request.
- No new dependency without asking in the issue first.

## Security issues

Never report a vulnerability in a public issue. Follow [SECURITY.md](SECURITY.md) to report it privately.

## The name

The code is Apache-2.0; the name SHADE and its brand stay RG Digital's. See [TRADEMARKS.md](TRADEMARKS.md).
