---
title: A copy of the unpublished work
description: An encrypted copy of what a machine holds and no remote has, how it is taken, watched and written out again.
type: architecture
status: active
created: 2026-12-30 20:05 +04:00
updated: 2026-12-30 20:05 +04:00
---

# A copy of the unpublished work

A machine people and agents work on holds files nobody has published: changes that are not committed, commits
that are not pushed, stashes, folders no remote knows. They go with its disk. `devkit backup` keeps an encrypted
copy of exactly that in one folder on another machine, and changes nothing in the projects.

```bash
devkit backup snapshot --plan          # what would be copied; writes nothing
devkit backup snapshot                 # copy what changed since the last one
devkit backup list                     # the copies there are
devkit backup restore <empty folder>   # write the newest one out, or --snapshot <id>, --folder <name>
devkit backup prune                    # remove what time or the limit no longer keeps
devkit backup check                    # exit 1 when the last whole copy is too old
devkit backup watch                    # the checks for the observers of both machines
```

Each answers `--json` too (`DevkitCliOutputSchemas.backup` of `stitchdevkit/cli`).

## Setting it up

The machine needs `git`, `tar`, `zstd` and `age`; one that is missing is named. The key is an ordinary age
identity. **Keep a second copy of it off the machine**: without it nobody opens the copies.

```bash
age-keygen -o <key file>
devkit projects folder <directory>
devkit settings work-backup --value '{"store":"<ssh alias>:/<folder>","key":"<key file>"}' --why "<reason>"
devkit backup snapshot
```

| Setting | What it says |
|---|---|
| `work-backup` `store` | `/folder` of this machine or `<ssh alias>:/folder` of another. A store belongs to one machine; two of them in one folder would remove each other's copies |
| `work-backup` `key` | the file with the age identity |
| `work-backup` `quotaGb` | how much the store may hold, 6 unless set |
| `work-backup` `keepFreeGb` | how much stays free on the disk of the store, 10 unless set |
| `work-backup` `folderGb` | how much of one repository or folder is taken, 2 unless set |
| `work-backup-leave-out` | folders that are not copied, by their path in the folder of the projects, each with its reason |

The names of machines, folders and projects lie only in the settings of the machine. DevKit does not start the
copies by itself: a timer of the machine runs `devkit backup snapshot`, once an hour is meant.

## What is in a copy

Every repository and every folder under the folder of the projects is looked at, a repository inside another one
too.

- **A repository with a remote**: files that differ from the last commit or are new, the names of the removed
  ones, the branch and the commit, and a Git bundle with the commits and stashes no remote has. What Git ignores
  is not in it.
- **A repository without a remote**, or whose remote is a folder of this machine: all its files and all its commits.
- **A folder without a repository**: all its files, without what tools make again (`node_modules`, `dist`,
  `.venv`, `target` and the like).

Git is asked with `--no-optional-locks`, so that not even its index is written again.

A **secret** is told by its name and never opened: `.env` files other than a template, private keys and
certificates, `.ssh` and `.gnupg`, tokens and files of credentials (`work-backup/secrets.ts`). The copy names what it
left out. Secrets need a place of their own, and the key of the copies should not open them.

Past `folderGb` the largest files of a folder are left out and named, so that one recording does not cost the copy
of a thousand sources.

## Whole, or not a success

A copy in which something could not be read is kept and answers `incomplete` with exit 1, naming each file. It does
not renew the last success: the age goes on growing until a copy holds everything again.

- A store that does not open is an error (`work-backup-store-unreachable`) and never an empty store.
- Without room, by `keepFreeGb` or `quotaGb`, nothing is written (`work-backup-disk-short`, `work-backup-quota`).
- While a heavy run holds the machine a copy is `postponed`, unless the last one is more than two hours old. `--now`
  does not wait.

## In the store

```text
index.json.zst.age          the copies, and which pack holds which contents
snapshots/<id>.json.zst.age  what one copy holds: folders, files, digests
packs/<id>.tar.zst.age       the contents that copy added, each under its SHA-256
last-success                 when the last whole copy was made, in the open
```

Contents are kept once: an hour in which nothing changed adds nothing and renews `last-success`. A file is copied
first and the digest is of the copy, so a file written at that moment is kept as the bytes that were read. A file
gets its name in the store only after every byte arrived.

All copies of the last day stay, then one for each day of two weeks, then one for each week of eight. When the
store is over its limit the oldest go first, and the last one always stays. The index is written before a file is
removed, so a break between the two leaves a file nobody names, and the next copy removes it. A pack that is gone
from the store takes its copies along, and its contents are written again.

## Writing a copy out

`restore` writes into an empty folder, never into the projects, and compares each file with its digest. Beside the
files lies `.work-backup/<repository>` with `repository.json` (remote, branch, commit, removed files, stashes) and,
when there were unpublished commits, `commits.bundle`:

```bash
git clone <remote> <repository> && cd <repository>
git fetch <restored>/.work-backup/<repository>/commits.bundle 'refs/heads/*:refs/heads/restored/*'
git checkout <the commit of repository.json>
cp -a <restored>/<repository>/. .
```

A stash is a commit named in `stashes`: `git fetch <commits.bundle> <commit>`, then `git stash apply <commit>`.

On a machine that has only the key, `--from <store> --key <file>` stand for the setting.

## Whether the copies go on

Two checks watch the last whole copy, each from its own side, so one late copy is one alarm:

| Where | What it counts | Limit |
|---|---|---|
| on the machine itself, `devkit backup check` | the hours this machine was awake, because a laptop that slept changed nothing | 3, `--awake-hours` |
| beside the store, the age of `last-success` | every hour, so a machine that is gone or away is noticed too | 24, `devkit backup watch --hours` |

The check of the machine reads its own record and does not call the store. While the store cannot be reached, as on a
trip, it stays quiet and leaves the alarm to the other one. `--hours` counts all hours here too, for a machine whose
store nobody watches.

`devkit backup watch` prints both checks for an observer. The one of the machine runs `devkit backup check --json`,
whose answer has `ok`, `value` (the hours awake) and `message`, under 160 characters and without a path. What the last
try said may name a file and stands apart, in `lastTry`. A check that cannot judge prints no JSON, so an observer shows
a broken check and not a late copy.

## Tests

`packages/sdk/release/test/work-backup.test.ts` takes real copies of real repositories: every file back by its
digest, `.git` unchanged to the byte and the time, a foreign key, secrets, a full disk, the limit, a lost pack, ssh
that does not open. `packages/sdk/release/test/work-backup-freshness.test.ts` holds the ages and what time keeps.
