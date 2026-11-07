# Security policy

## Reporting a vulnerability

Please report security vulnerabilities **privately**, never in a public issue, discussion or pull request.

Use GitHub's private vulnerability reporting: on this repository, open the **Security** tab and choose **Report a
vulnerability** (or go to `https://github.com/shadehq-dev/shade-services/security/advisories/new`). Only the maintainers
see the report. Or email RG Digital at **security@rg-digital.dev**. Dutch or English, whichever you prefer.

Please include:
- what is affected (the route, the version or commit);
- how to reproduce it, step by step, or a proof of concept;
- what an attacker could do with it, as you see it.

We will acknowledge the report, keep you informed while we look into it, and agree with you when the details are
published. Please give us a reasonable time to fix the issue before you disclose it.

## Scope

In scope: shade-services' own code in this repository (its API, the confinement of the containers it runs, its egress
proxy and its calls to services).

Out of scope:
- vulnerabilities in third-party dependencies that shade-services does not make worse (please report those upstream;
  tell us too if shade-services is affected in a way that needs a change here);
- the configuration of a particular server or deployment that runs shade-services;
- the services a client runs on it, and SHADE itself: a hole in SHADE goes to `shadehq-dev/shade`, and SHADE's other
  repositories (the documentation, the website, the plugins) have their own;
- denial of service by sheer volume, social engineering and physical attacks.

Only test against a host you run yourself, or one whose owner has given you written permission.

## Status

shade-services is **pre-release**: it is not meant for production use yet, there are no supported releases, and fixes
land on the `main` branch. This section will list the supported versions once releases exist.

## Credit

If you wish, we credit you by name (or handle) in the advisory and the release notes for the fix. Tell us in your
report how you want to be credited, or that you prefer not to be.
