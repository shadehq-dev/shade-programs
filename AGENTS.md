# shade-services

A host for a SHADE instance's own programs, as containers, approved and watched from SHADE's admin (SHADE's decision 0002 point 14). `README.md` describes what it does and how to run it.

Every change in this repo follows the engineering principles in `engineering-principles.md`: @engineering-principles.md

- Read SHADE's decision records (`docs/decisions` in `shadehq-dev/shade`, 0002 point 14 for this host) before proposing a change of direction.
- Ask before adding a dependency.
- CI is off until the first stable release: run `pnpm typecheck` and `pnpm test` locally before a PR.
