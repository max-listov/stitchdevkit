---
title: Small applications
description: From a folder with a page, a small server or one SQLite file to a stand and a release on a node, in one short declaration.
type: architecture
status: active
created: 2026-12-26 05:40 +04:00
updated: 2026-12-26 19:27 +04:00
---

# Small applications

A small application takes one declaration of a few lines, runs on a stand with `devkit dev up` and goes to a
node with `devkit setup`. DevKit alone is enough: nothing here needs StitchKit, a `CHANGELOG.md` or a version.

| Application | Roles | What runs on the node |
|---|---|---|
| A site of files | `web: staticSite()` | nothing: nginx reads the files of the release |
| A site and a small server | `web: staticSite({ dir: 'site' })`, `api: bunApi()` | one process |
| A server that keeps its data in SQLite | `api: bunApi()`, `migrate: sqlite({ dir: 'migrations' })` | one process and one file |

## What the folder holds

```ts
// devkit.config.ts
import { bunApi, defineApp, sqlite } from 'stitchdevkit/app';

export default defineApp({
  id: 'notes',
  roles: { api: bunApi() },
  migrate: sqlite({ dir: 'migrations' }),
});
```

- `package.json` has the scripts `check`, `test` and `build`. A site with a script `dev` is shown on the
  stand by it, one without by Bun's own server of HTML pages.
- `.passport.json` says which name each role answers to: `domain.sites[]` with `domain`, `environment` and
  `target`, the id of the role.
- A site beside a server lies in a folder with a `package.json` of its own, because the two are built
  apart (`app-site-needs-its-package`).

Vite does not read `PORT`, so its script takes the port from the stand:
`"dev": "vite --host 127.0.0.1 --port $PORT --strictPort"`.

## On a stand

`devkit dev up` starts the roles, waits for the page and prints its address. Two applications never share
a port, and each has its own SQLite file, `.data/app.sqlite` in the checkout, kept out of Git.

## On a node

`devkit setup` makes the first release, `devkit deploy` the next ones, `devkit rollback` returns to the
previous one. `--local` says that the node is this machine and no SSH is needed.
A Git remote is needed in neither case: the source goes to the node with the release.

`devkit setup` makes what is missing: the folders of the deployment, its bare repository and the system
account its unit runs as. It can be repeated: a commit that changes nothing served leaves the release as it is.

What only the owner of the machine can give is asked for by name, with the line to add:

- a domain for projects, or a name for this one ([The address](#the-address));
- a package that is not installed, such as `acl` for `setfacl`.

A site of files is not released without its name. An application with a server is, because a proxy on
another machine or a server written by hand may answer for it; the release then says that it wrote no route.

## The address

`tls: { owner: 'node-issued' }` on a role leaves its certificate to the node. The name comes from
`.passport.json`, and nothing else is written:

```ts
roles: { web: staticSite({ tls: { owner: 'node-issued' } }) },
```

`devkit setup` then does the rest and ends with `Open: https://…`. A site of files that cannot be released yet,
for example without `packageManager` in `package.json`, is refused before its name is asked for.

1. It asks whether the project may have the name. The owner of the machine opens a domain once, and a free
   name in it needs no further word.
2. It puts a server for the name into nginx for the time of the check and asks the name for a word only this
   node knows. That answers for DNS, the firewall and a translated address at once.
3. certbot of the node asks for the certificate. Its own timer renews it and reloads nginx each time.
4. The name is written into the profile of the node for this deployment, last of all. A refusal before
   that leaves nginx and the profile as they were.

A name that does not lead to the node is answered with the DNS records to add. After they are there, the same
command goes on; what is done already is kept.

The name is free again when the site is removed from the node with `deployment-retire`, and certbot forgets
its certificate. A name taken out of `.passport.json` stops answering with the next release while the site
keeps another of its names, and the `devkit setup` after that gives it back. A site whose names all change
answers under the old ones too until it is removed.

**The owner of the machine does this once:**

| What | How |
|---|---|
| a directory of nginx for the node | `routes.includeRoot` and `routes.exposureAddresses.public` in the profile, and an `include` of the directory in the `http` block |
| the account of nginx, for sites of files | `devkit settings web-server user www-data --why "the web server"` |
| certbot | `apt-get install certbot` |
| a domain for projects | `devkit settings site-zones --value '["apps.example.com"]' --why "names of projects"` |

A DNS record `*.apps.example.com` that leads to the machine makes every new name in the domain work at once.
Opening a domain agrees to the terms of the certificate authority for its names. Another authority, an account
or a mail address go into `/etc/letsencrypt/cli.ini`.

A certificate you have already is named by its files: `tls: { owner: 'external', certificateFile, keyFile }`.

## The version of a release

An application without `release` in `package.json` and without a `CHANGELOG.md` is released by its commit:
no notes, no tag, no `devkit verify` before the release. The first of the two that appears turns versions on,
and the release then asks for the whole of it ([product-release.md](product-release.md)).

## One SQLite file

`sqlite()` keeps the file in the state of the deployment, so a release and a rollback leave it where it is.

| Field | Meaning |
|---|---|
| `dir` | migrations, `<dir>/<name>/migration.sql`, applied in the order of their names; without it the application makes its own tables |
| `file` | the file below the state root, `data/app.sqlite` unless set |
| `env` | the variable every role reads its path from, `DATABASE_PATH` unless set |
| `reviewed` | migrations a person read and admits although their SQL takes something away: name, `sha256`, reason |
| `inputs` | what selects database work in place of the migrations |

What a release does with the file:

1. It judges the pending migrations. SQL that drops or rewrites data is refused until `reviewed` names it.
2. It writes a whole copy to `state/restore-points/`, readable by root alone. The application goes on
   writing meanwhile. As many copies are kept as releases.
3. It applies all pending migrations in one transaction.
4. It starts the new release and checks it.

**An interrupted release changes nothing.** A release killed in the middle of a migration leaves the file as
it was and the previous release serving and writing; the next release starts over.

**A rollback returns the code, not the data.** Rows written after the release stay, and the previous release
reads a file with the newer tables. So a migration adds first and takes away one release later.

To return the data as well, stop the service, put the copy in the place of the file, delete `app.sqlite-wal`
and `app.sqlite-shm` beside it, and start the service.

`devkit sqlite migrate | prepare | copy | check` is the same work by hand.

## What it costs

Measured on Debian 12 with Bun 1.4.5: a released server of this size holds about 30 MB of resident memory in one
process, a site of files none. A role of a stand is one process too, 29 to 41 MB.
