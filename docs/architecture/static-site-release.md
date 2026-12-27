---
title: Releasing a static site
description: A release target without a process — a directory of ready files served by the node; the declaration contract, the route, activation, verification from the node and the move from a manual vhost.
type: architecture
status: active
created: 2026-11-12 10:39 +07:00
updated: 2026-12-26 05:40 +04:00
---

# Releasing a static site

A site made of ready files — a landing page, documentation, a storefront — is released by the same engine as
an application. Such a release has no process, no supervisor row, no port and no log; everything else is
shared: the exact commit, the sealed manifest, the activation transaction, the probes after it, the return to
the previous release, the retention of generations and observation. There is no separate release path for a site.

## Installation

A site without DevKit installs it with two commands, without hand-written files:

```bash
devkit gate-declaration . --scripts check,lint,test
devkit consumer-update .
```

The first writes `.devkit/gate.json` from the `package.json` scripts — the gates with which DevKit checks the
repository on an update and which the site release runs before delivery. The second installs DevKit with
the ownership of one root (`stitchdevkit` in `devDependencies` of the root `package.json`): a repository with
several installation boundaries needs `--install <declaration.json>` (the format is in `--help`). A repository
with `check` and `test` scripts needs no `.devkit/gate.json`: its gates are the default gate of those scripts,
and the first command can be left out. Without either, the installation answers `adoption-required` before the
launch and before the issuing node, names the missing script and prints the first command with the scripts the
repository has. A refusal of the issuing node names the code,
the cause and the call's trace, and
a refusal that a repeat clears is repeated by the controller itself — the refusal contract is described in
`consumer-adoption.md` (the issuer section). This is how the controller (the DevKit of the machine where the
command was typed) and an issuing node of version 0.270.0 and newer behave; a refusal of an issuing node of an
earlier version reads as a status without a cause.

The declaration imports `.devkit/gate.json` as JSON (`with { type: 'json' }`): the repository's
`tsconfig.json` keeps `resolveJsonModule: true` and a `module` from `esnext`/`preserve`/`nodenext`, otherwise
the type check refuses on the import.

## What the repository declares

The declaration is `defineStaticSiteRelease` from `stitchdevkit/release`, exported as
`staticSiteRelease` in `scripts/release/declaration.ts`. The runner is the same as an application's
(`runReleaseProjectCommand`).

```ts
import { defineStaticSiteRelease } from 'stitchdevkit/release';
import gate from '../../.devkit/gate.json' with { type: 'json' };

export const staticSiteRelease = defineStaticSiteRelease({
  site: {
    id: 'landing',
    inputs: ['src/**', 'public/**', 'package.json', 'bun.lock'],
    scripts: { build: 'build' },
    gate,
    serving: {
      root: 'dist',
      cleanUrls: true,
      immutablePrefixes: ['/_assets/'],
      notFoundPage: '404.html',
    },
    route: {
      tls: {
        owner: 'external',
        certificateFile: '/etc/letsencrypt/live/landing.example/fullchain.pem',
        keyFile: '/etc/letsencrypt/live/landing.example/privkey.pem',
      },
    },
    verification: {
      domain: 'landing.example',
      sitemap: 'sitemap.xml',
      files: ['/og.png'],
    },
  },
  project: {
    branch: 'main',
    deploymentReaders: [{ user: 'www-data' }],
    productRelease: {
      unit: { versionStrategy: { kind: 'calendar', timeZone: 'UTC' } },
    },
  },
});
```

`project.deploymentReaders` names the account the node's web server reads the site as. The runtime
root admits only root and the deployment's own group, so the release lets each named reader across
it, and no further, by a POSIX ACL entry with `--x`: the release tree under `current` is readable to
it, `state` is not. A site without a reader is refused before the release
(`deployment-readers-missing`), since its server would answer 403 to every page; a group is named as
`{ group: '<group>' }`. "Who may enter a deployment" in `systemd-migration.md` has the whole barrier.

`project.productRelease` connects the site to the same product-release contract as a managed
application (CalVer or SemVer in root `package.json` and `CHANGELOG.md`, sealed into
`runtime-manifest/v1` and exposed as `productRelease` in `host-apps-snapshot/v3`). When
`unit.shippingPaths` is omitted, literal paths are derived from `site.inputs` (stripping trailing
`/**` and `/*`; mid-path globs refuse and ask for an explicit `shippingPaths` list). When
`productRelease` is declared, `first-host` also checks `product-release-registry` on the node.

The site's gates are the repository's gates, by the rule DevKit checks the repository by on an update: the
commands of its `.devkit/gate.json`, or, for a repository without that file, the default gate of its
`package.json` scripts (`check` and `test`, with `db:generate`, `lint` and `build` when present, and
`bun devkit quality check` when `.passport.json` declares rules and `lint` does not already run it). There is no
second list in the declaration. The declaration imports the file, or the scripts and the passport, as JSON, and
they travel in the runner to the node, so both machines plan the same gates:

```ts
import manifest from '../../package.json' with { type: 'json' };
import passport from '../../.passport.json' with { type: 'json' };

// in site:
gate: { packageScripts: manifest.scripts, passport },
```

Scripts without `check` or `test` give no default gate, and the declaration is refused with
`static-site-gate-underivable` naming the missing script. Each command is `bun run <script>`, which becomes the
gate `<id>-<script>`, where the script name is written in lowercase letters, digits and hyphens
(`lint:biome` → `<id>-lint-biome`, `typeCheck` → `<id>-typecheck`), or the quality step, which becomes
`<id>-quality`; two commands of one id are refused with `gate-command-repeated`, any other form with
`gate-command-unsupported`.

The site is built on the machine that releases it (`buildMode: 'portable-artifact'`,
`buildSite: 'producer'` — the facade declares them itself), and the node gets only the files. The dependencies
are installed with `bun install --frozen-lockfile`: the site does not need to keep an installation script of its
own. The site reads no variables and declares no environment file: like every deployment's, it is the node's
answer (the file the deployment's link already names, else `<envRoot>/<id>/<env>.env` from the node profile),
and the first release creates it itself, empty, with mode `0600`. Which account the node's web server
runs as is the node's answer too (`webServer` in its profile): the node lets it across the
deployment's runtime root to read the site, and refuses the release with `deployment-readers-missing`
while its profile names none. The stage journal
of the first release is written from the first stage: a missing file for a project that reads no environment
is an empty source for journal redaction. The site's identity files are the root `bun.lock`: the site does not
need to keep a package of its own in `scripts/release/`.

What comes out of this is an ordinary release project: the `static` supervisor
(`createStaticSupervisor`), `processes: []`, one manifest target `kind: 'static'`, one route to
it and the probe `site-pages`. A project with the `static` supervisor and processes, like a project without
processes with another supervisor, is refused by the schema (`static-supervisor-runs-nothing`,
`release project declares no process`); a manifest holding only `static` targets under a process
supervisor is refused as `static-target-needs-static-supervisor`, while a hybrid managed
application (`defineManagedApplicationRelease`, `systemd` or `pm2` supervisor) may declare
`kind: 'static'` file targets derived from served `parts` beside its supervised process targets
(switching `<runtimeRoot>/current` atomically after process readback). A standalone static-site
project does not declare a database (`static-supervisor-has-no-database`), and a target that is
started is refused under the `static` supervisor as `static-supervisor-serves-static-targets`.

`serving` is four properties of serving, not a server configuration. The object is strict: there is nowhere
to put an nginx directive into it. `root` and `notFoundPage` are simple path segments inside the release
(letters, digits, dot, hyphen, underscore): a space, a quote, `;`, a curly brace, `..` and `$` are refused
where the declaration's author reads it. `$` is the main one in this row: a path with it would become a server
variable, and the request would choose the directory. The node holds the same boundary once more for the
directory it composes itself, before rendering.

| Property | What it means |
| --- | --- |
| `root` | The release directory that is the site, as the build leaves it |
| `cleanUrls` | `/about` answers from `about.html` or `about/index.html`; `/about.html` and `/docs/index.html` are redirected to the address without the extension. One page, one address |
| `immutablePrefixes` | Prefixes of files named by their content: `Cache-Control: public, max-age=31536000, immutable`. Everything else is `no-cache`, because activation changes a file under the same name |
| `notFoundPage` | The site's page with which a missing address is answered, with status 404 |

The names the site answers on are in the passport: `domain.sites[]` with `target: "site"`, and beside it
`domain.placement.ports.notApplicable` with a reason: the site takes a name and does not take a port. The
node issues a port to a role that runs; a site's `port` only says where a running role is served today,
for the first release to adopt (see the passport document). A site placed on a target that is neither files of this release nor
a role that reads a port is refused (`runtime-placement-unreadable-role`).

## Activation

A release is laid out in `<runtimeRoot>/releases/<sha>`, as for an application, but holds only what
the node serves and reads. The site is built at the producer and starts nothing, so its worktree
is checked out sparse: from the commit `.passport.json`, the root `.gitignore` and the files the node
reads from the tree (the runtime adapter's manifest and lockfile and `candidate.identityFiles` — for a site
`bun.lock`) and the picture the commit's passport names as the project's face (`presentation.asset`),
the rest is the artifact's files and the node's records (`.release.json`, `.release/`). The repository's
sources, other documentation and backlog are not in the release directory. The commit's other files are marked
in the worktree index as skip-worktree: `git status` is clean, and the release is accounted for, retained and
deleted like any other.

Why the node needs `repo.git` if the site is built at the producer: the node itself, under the release lock,
proves that the commit advances the branch rather than taking it back (`release-engine.md`, "in all three
places the question is asked"), reads the passport of exactly this commit and owns its releases through
worktree registration. The price is that the repository's history lies on the node in `repo.git`; it is not in
the release directories.

Activation is one
atomic change of the link `<runtimeRoot>/current`. The node serves `<runtimeRoot>/current/<root>`,
so a request after the change answers from the new release, and a request before it from the previous one: for
the new release to start being served, no nginx reload is needed, and a return is just as instant. The
node's fragment disables `open_file_cache`: a cache of open files would keep serving the release the
link was taken from. A node that writes the fragment writes it at every activation, checks the
configuration and reloads nginx, as for an application; with an unchanged route the fragment's bytes
are the same.

A repeated release of the same SHA is a no-op. A probe refusal after the change returns the link to the previous
release before the accepted generation is published. The first release has no previous one: its refusal removes
the link and returns the routes the release replaced — a site that has never passed a probe is served by
nobody. `deploy --rollback <sha>` returns a retained release by its SHA. Retention of
generations and cleanup are shared (`retainedReleases`, `retention`).

## Route

The route is the same as an application's: domains, TLS and listeners; instead of a loopback upstream it carries
a directory. In the sealed manifest the route has `serving` (a copy of the target's properties) and no
`upstream`; a route points at exactly one of the two.

Who writes the vhost is decided by the node, as for an application (`node-control-plane.md`, "Project-owned
routes and explicit node generation"). Without a domain grant the node writes nothing and only
observes the project's vhost; with `routes.includeRoot` and one matching
`routes.domainPolicies` entry it writes the fragment itself: a server block with `root` and `try_files` in every
location that serves a file. The node reads its own fragment back with the same grammar as the
machine: the served directory is the `root` in effect in a location with `try_files` (its own or
inherited from the server), and a `root` without `try_files` (like that of the ACME challenge location) does not
count as the site's directory. Only a files route is read this way: a proxied route is still
read by its upstreams, and a files directory in its server blocks does not belong to it.
Observation of a hand-written vhost compares the directory that answers on `/`; another
directory there is a divergence, whatever a side location serves, and an `alias`, a condition or a
rewrite at the server level leave the answer unknown.

A file from `immutablePrefixes` gets the long cache only when it is served: a 404 answer under such a
prefix does not get pinned in the browser.

Text compression is declared in the fragment and does not depend on the node's shared `nginx.conf`: `gzip on`,
`gzip_vary on`, from 1024 bytes, the types css, js, json, manifest, xml, rss, svg and plain text; HTML
is compressed by `gzip on` itself. Media are already compressed and go as they are.

## Verification from the node

The probe `createStaticSiteProbe` requests the site from the node's own listener under the site's name: the
`Host` header is the domain, under TLS it is also the handshake's server name, and the certificate is checked
against it. The answer belongs to this node, not to a cache, a load balancer or another machine that still
carries the same name.

- Pages: a declared list, a `sitemap` inside the site's directory, or both. Each must answer
  200; a redirect is not a page. A sitemap index names maps, not pages: every map it names
  is read from the site's directory. A probe that has nothing to ask about refuses rather than
  passes.
- Sample files: the length of the answer is compared with the length of the file in the release. A file
  truncated during delivery answers 200 like any other. The request asks for an uncompressed answer: a compressed
  one does not name its length.
- The listener address by default is the node's loopback. A route that the node listens on at one address
  (exposure `tailnet`) names it: `verification.address`.
- The whole probe has 120 seconds: a site where every address hangs is refused within minutes.
- The refusal names every address and what it answered, not the first one: a release that lost its directory is
  recognized by the list.

The probe runs in the `post-activation` phase, and its refusal returns the link.

## The site does not lose addresses

Before the files travel, the release compares the pages the node serves now with the candidate's
pages. The node answers with the same question by which it names the files it already has
(`artifact-held/v2`, the `served` field): the pages of the release the link points to, by the `serving`
rules of that release itself, and before the first release the `.html` files of the directory served by the
`root` of the domain's hand-written server block. A page is an `.html` file of the site's directory, except
`notFoundPage` and files under `immutablePrefixes`; a page's addresses are those at which the node's fragment
serves it (`pageAddresses`): with `cleanUrls` `about.html` is `/about`, `about/index.html` is `/about/` and
`/about`, without `cleanUrls` the file name.

The canonical address of every live page must answer in the candidate, otherwise the release refuses before
delivery: `site-addresses-lost: N address(es) the live site answers at are not in the candidate: …`.
A deliberately removed address is declared in `site.retiredAddresses`; a removed address the candidate
still answers on is refused (`site-addresses-retired-but-served`), and a removed one the live site no longer
serves is named in a line — the entry can be removed. New pages pass without a declaration. A node
that could not read its pages (nginx does not print itself, the directory is not readable) answers
`unknown`, and the release refuses with `site-addresses-unknown` rather than passing silently.

## An artifact for any machine

A directory of files is the same on any OS, so the machine that built it need not be of the same
kind as the node. The artifact of such a release carries the target `any` in all three fields (`platform`,
`arch`, `runtimeVersion`), and only a release that starts no
process accepts it. A release with processes refuses such an artifact (`platform-mismatch`): bytes that
are executed are built for the machine that executes them. `any` in only some of the fields is not a target.

The build on the producer's machine and the delivery of only the missing files are described in
`managed-deployment.md`, "Artifact delivery". The site gets the target `any` by itself, because it
has no processes. A repeated release without changes in the files transfers only the artifact's
description; files that did not change are hard links to the previous release in the new one.

## Readiness before the first release

With `transport.default: 'local'` or `--local` the node is this machine: it is read without SSH.

`bun scripts/release/runner.ts first-host` for a site checks both machines in one pass and
changes nothing. On the producer's machine:

| Check | What is required |
| --- | --- |
| `package-manager` | `package.json` names `"packageManager": "bun@<version>"` |
| `peer-dependencies` | the libraries DevKit takes as peers are declared with a version in its range (not `latest`) |
| `scripts` | every `package.json` script the release runs is declared |
| `gate-declaration` | the release runs exactly the repository's gates: the commands of `.devkit/gate.json`, or without it the default gate of the `package.json` scripts |
| `ignored-artifacts` | `.release-artifacts/` is ignored by Git; `devkit consumer-update` adds this to `.gitignore` itself |
| `git-lfs` | a repository with files in Git LFS is released from a machine that has `git-lfs` and the objects |
| `release-tree` | the commit holds every file the node reads from the release tree (`package.json`, `bun.lock`) |
| `node-tools` | on the node `bun`, `git`, `tar`, `getfacl` and `setfacl` (package `acl`) are available to non-interactive ssh |

On the node, this commit's runner, put there for the time of the question, reads its profile, nginx and
disk:

| Check | What is required |
| --- | --- |
| `repository` | a bare repository at `repositoryRoot`; otherwise `git init --bare …` is printed |
| `runtime-root` | the directory exists and is writable by this account |
| `served-directory` | every directory above the site is traversable for the server's account (`o+x`) |
| `domain-grant` | `routes.includeRoot`, an address in `routes.exposureAddresses` for the exposure of the site, and a `routes.domainPolicies` entry for the deployment and the passport's domains; if the name is currently served by a hand-written file — `predecessor` with its path and current `sha256`, and the entry keeps everything this file did (otherwise — lines of losses and a ready entry) |
| `route-logging` | a node with `routes.logging` — the site's route declares `route.logging`; `staticSite()` declares it by itself |

For every failed check a command or a ready profile entry (with the
computed `sha256` of the previous vhost) is printed. The answer `ready` comes when all checks of both machines
pass; otherwise the command exits with code 1.

## Observation

The row of the `static` target in `apps status` and in the node's catalog (`contract: 'static'`) says which
release the link names. This is read, not taken from the registration:

| State | What was read |
| --- | --- |
| `running` | The link names the registered release |
| `degraded`, `release-link-names-another-release` | The link names another release; `releaseSha` is the one being served, `activeReleaseSha` the registered one |
| `missing`, `release-link-absent` | There is no link, or it names a release that does not exist |
| `observer-unknown`, `release-link-unreadable` | The link cannot be read or names something that is not a release |

There is nothing to restart: `apps restart` answers `unsupported-contract`. The site's route is visible in
`node-routes-read` and in the locator with the destination `file://<runtimeRoot>/current/<root>`.

## Moving from a manual vhost

A site that until now was served by a hand-written server block moves to the node in one
transaction.

1. In the node profile: `routes.includeRoot`, the certificate root in `routes.credentialRoots` and a
   `routes.domainPolicies` entry for the deployment and the full set of the site's domains. The entry names
   the previous vhost: `predecessor: { file, sha256, scope }`, where `sha256` is the digest of the reviewed
   bytes of the file, and `scope` is `whole-file` or `domain-servers` (the file also holds foreign
   server blocks).
2. The certificate stays with its owner: the route declares `tls.owner: 'external'` with the paths, and
   renewal through a webroot is `acme` in the same profile entry.
3. The first release that sees the domain's server block outside the node's directory removes exactly the
   reviewed bytes, puts its own fragment, checks the configuration and reloads nginx once.
   There is no window without TLS: the old and the new block are swapped by one reload.
4. Any refusal after the write returns the previous bytes. An entry without `predecessor` with a foreign
   server block refuses with `domain-ownership-undeclared`; an entry whose `sha256` did not match the
   file, with `foreign-config-changed`. Nothing is changed in either case.
5. The node's fragment does not silently do less than the previous vhost. `first-host` and the capture itself
   read the domain's server blocks (`readPredecessor`): a redirect from :80 to https (and the certbot form with
   `if ($host …)`) is `redirectHttpToHttps`; an include of only `ssl_*` is `tlsIncludes`;
   `ssl_dhparam` is `sslDhparamFile`; another include is `serverIncludes`; a listen address beyond the node's
   address (`[::]`) is `additionalListenAddresses`; `http2`, `client_max_body_size`, an ACME location have their
   own fields; an include that does the same as the node's `routes.logging.securitySnippetFile` is the protection
   against scanners that the route's `route.logging` installs; the vhost's own `access_log`/`error_log` are
   written by the same `route.logging`. The previous vhost's locations that are explained by `serving`
   (`cleanUrls`, `immutablePrefixes`, serving by `try_files`, `notFoundPage` — `error_page 404` and its
   `internal` location), and `index` are not a loss; everything else (an own `add_header`, `return`, `rewrite`,
   a directive without a field) is a loss line. `first-host` prints a profile entry that keeps everything the
   fields carry, and without proxy fields; a capture with a loss refuses with `predecessor-parity-lost` before
   the fragment is written. `predecessor.acceptedLosses` accepts only directives without a field: the line of
   such a loss prints a ready element (`predecessor.acceptedLosses: ["add_header X-Frame-Options DENY"]`). The
   key is written into the node profile only when every DevKit that reads it — the node's DevKit and the release
   engine of every application on it — is 0.270.0 or newer: the profile is read strictly.
   The key does not remove the loss of a field (a redirect, a TLS include, a listener) — the field itself keeps it.
6. A node that owns route logs (`routes.logging`) installs the protection against scanners only for
   routes with `route.logging`: `first-host` names a site without it (`route-logging`), and the capture of a
   vhost that had the protection is refused without it as a loss.
7. Subsequent releases no longer find the foreign block, and `predecessor` is not read; the entry may
   stay in the profile as a trace of what was replaced.

## Boundaries

- A runner releases one declaration shape: an export of both `staticSiteRelease` and
  `managedApplicationRelease` is refused. A hybrid application that ships a static bundle beside
  supervised processes declares that bundle as a served part under `defineManagedApplicationRelease`
  (`managed-application-runtime.md`).
- A directory's address is written with a slash. `/docs` without a slash answers with the same page without a
  redirect, and its relative links are then counted from the level above; the
  `notFoundPage` page answers 200 at its own address.
- Returning the previous vhost restores its bytes; the file's mode and owner are set by whoever
  writes it (`0644`).
- A files route takes the whole origin: a `pathPrefix` other than `/` is refused.
- The site is built at the producer with artifact delivery. A CDN and the site's own functions are not part
  of the contract.
