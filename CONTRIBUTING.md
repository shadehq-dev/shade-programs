# Contributing to shade-programs

Thanks for helping. shade-programs is the host for a SHADE instance's own programs: a separate project beside SHADE, not
a plugin. What it does and how to run it is in the [README](README.md).

## Issues

Please open an issue for a bug, a question about how something works, or an idea. For a bug, the steps to reproduce
it, the version or commit you used, and the Docker version on the machine help most. Search the existing issues
first.

A change to SHADE itself (its admin's Programs screen, the tokens it issues) belongs in
[`shadehq-dev/shade`](https://github.com/shadehq-dev/shade). The host's design is in SHADE's decision 0006 point 2
(`docs/decisions/` in `shadehq-dev/shade`): read it before proposing a change of direction.

## Pull requests: not accepted

Pull requests from outside the team are not accepted in this repository; the team does the work itself. Open an
issue instead: that is how you contribute. When an issue you opened leads to a fix or a feature, you are credited
for it. The commit that resolves it carries a line `Reported by @<your GitHub username>`, and the release notes
name you as well.

## Security issues

Never report a vulnerability in a public issue. Follow [SECURITY.md](SECURITY.md) to report it privately.

## The name

The code is Apache-2.0. RG Digital made the name SHADE and its logo; see [TRADEMARKS.md](TRADEMARKS.md).
