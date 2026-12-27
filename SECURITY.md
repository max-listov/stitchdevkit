# Security Policy

## Supported versions

This project is pre-1.0. Security fixes are released on the latest `0.x` line only.

## Reporting a vulnerability

**Do not open a public issue or pull request for a security vulnerability.**

Report vulnerabilities privately through
[GitHub Private Vulnerability Reporting](https://github.com/max-listov/stitchdevkit/security/advisories/new)
(**Security** tab → **Report a vulnerability**).

Please include:

- the affected package version and entrypoint or CLI command;
- a clear description of the vulnerability and its impact;
- a minimal reproduction case when possible.

## Scope

In scope:

- signature and checksum verification in package distribution, release verification and the `install.sh` of a release;
- path, symlink, mode and archive boundary checks during installation, staging and updates;
- process isolation, environment filtering and run admission enforcement;
- policy and scanner bypasses in `stitchdevkit/quality`.

Out of scope:

- vulnerabilities inside consuming applications or third-party dependencies (report those upstream to the owning project).
