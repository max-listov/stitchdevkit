---
title: Settings of a node
description: One file with every setting of a machine, the command that shows and changes them, and how older versions keep working beside it.
type: architecture
status: active
created: 2026-12-26 00:27 +04:00
updated: 2026-12-30 20:05 +04:00
---

# Settings of a node

Everything a person decides about a machine lies in one file, `settings.json`, and is changed by one
command, `devkit settings`. The names are the same on every system; only the folder differs.

| System | Folder | Whose it is |
|---|---|---|
| Linux | `/etc/stitchdevkit` | the machine; `sudo` changes it, every account reads it |
| macOS | `~/.config/stitchdevkit` | the account |

What else lies there is not a setting:

- `profile.json` says which node this is; `devkit setup` and the installer write it;
- `deployments/<project>/<env>.json` says where an environment is released to; `devkit bind` writes it;
- `publication-observers.json` and `release-publisher.json` belong to the machine that publishes, with the
  keys beside them; no command here reads or moves them.

## Show and change

```bash
devkit settings                                       # every setting, its value and what it changes
devkit settings free-disk                             # one of them
devkit settings places 2 --why "the machine got more memory"
devkit settings priorities app-alpha 80 --why "its release goes out today"
devkit settings traffic-switch listen 127.0.0.1:8080 --why "the node runs the switch"
devkit settings run-budget --value '{ "memoryMb": 9216, "cpuPercent": 400, "scratchMb": 3072 }' --why "…"
devkit settings free-disk --reset --why "back to the default"
```

`--dry-run` judges a value and writes nothing, `--json` is for a program. A change needs `--why`: it is
kept in the journal of the settings with the value before it, in the state folder of the node
(`/var/lib/stitchdevkit/state`, `~/.local/state/stitchdevkit`).

A value is judged first, and a refused one leaves the previous in force:

- its form, by the schema of the setting (`node/settings/contract.ts`);
- `places`, `run-budget` and `run-slice` together, by the memory the machine gives its runs
  ([below](#the-budget-against-the-memory-of-the-machine));
- `pause-stands` and `keep-stands`, by systemd: a service it does not have is refused, a service that went
  away since is only reported, and no service is in both lists.

A setting that cannot be read stops only what asks for it: a broken `web-server` does not close the queue.
A file that is not JSON stops every reader by name (`node-settings-unreadable`), because reading it as
«nothing is set» would let runs past the queue.

## The settings

| Setting | What it changes |
|---|---|
| `places` | how many heavy runs work at once; without a number runs are not queued |
| `short-places` | how many runs known to take up to 3 minutes may work beside the full places, 1 unless set; with 0 they wait in turn |
| `short-place-cores` | from how many processors on average a short run takes no place beside the full ones, 1.5 unless set; it still goes before the long runs. With 0 every short run may take it |
| `load-limit` | from what load average for each processor a new run waits while another one works, 4 unless set; with 0 neither the load nor [the gap between two starts](./shared-run-admission.md#no-run-starts-on-an-overloaded-machine) is asked |
| `swap-limit` | from how many gigabytes of used swap a new run waits while another one works and the machine still writes to swap; 0, which it is unless set, does not ask |
| `run-memory-limit` | how many gigabytes the processes of one run may hold on a Mac before [it is stopped](./shared-run-admission.md#a-run-on-a-mac-has-a-limit-too), or what its `--memory-mb` names when that is more; 0, which it is unless set, stops none |
| `delivery-wait-limit` | after how many minutes in the queue a run takes the next place before a delivery opened with `--first`, 20 unless set |
| `run-budget` | memory, processor share and scratch space of one run, held by systemd |
| `run-slice` | the systemd slice of the runs, and with `slicePercent` the part of it they may hold |
| `run-oom-score`, `run-disk-reserve`, `install-cache`, `queue-folder` | how early the kernel ends a run, the bytes left free beside scratch, the shared package cache, where the queue lies |
| `release-install-cache-limit` | gigabytes of the disk the packages kept between local checks and release builds may take, 2 unless set; past it they are removed and downloaded again |
| `priorities` | which projects go first in the queue, 1 to 100 |
| `resource-locks` | external `flock` lock files probed before admitting runs that declare `--needs <resource>` (absolute path or `$TMPDIR/<relative-path>`) |
| `outside-queue` | from what load work beside the queue is named |
| `pause-stands`, `keep-stands`, `stand-slice` | services a run may stop for memory, the ones it may not, the slice they are in |
| `free-disk`, `build-directory-quota` | gigabytes free before a heavy run starts, gigabytes a build directory may hold |
| `kept-releases` | the most releases of one project the node keeps |
| `build-resources` | what the build of a release may take |
| `stand-defaults`, `stand-parking` | account and Bun of a stand that names none, when a stand sleeps |
| `apps-root`, `env-root` | where new applications and their environment files are put |
| `app-account`, `app-budget`, `app-ports`, `web-server` | account, budget and ports of an application that names none, the account that reads a static site (`web-server` takes `{ "user": … }` or `{ "group": … }`, one of the two) |
| `site-zones` | the domains a project may take a free name in by itself ([small-apps.md](small-apps.md#the-address)) |
| `take-releases-from` | the machines whose releases this one keeps copies of, each with the topic it announces them on ([release-history.md](release-history.md#taken-from-a-machine)) |
| `work-backup`, `work-backup-leave-out` | where the encrypted copy of the unpublished work of this machine goes and which key opens it, and the folders it does not take ([work-backup.md](work-backup.md#setting-it-up)) |
| `traffic-switch` | the address of the traffic switch; the next `devkit update` starts it or removes it |

Without `run-budget` the node keeps its queue by file locks alone, which is all a machine without systemd
can do. Such a queue lies in `queue-folder`, else in the state folder of the account, else in the state
root of the profile.

### The budget against the memory of the machine

A budget is compared with the layout the machine publishes (`fleet-host-resources/v1`, at
`/var/lib/fleet/host-resources.json` or where `DEVKIT_HOST_LAYOUT_RECEIPT` says). The layer whose `cgroup`
ends in the slice has to be of role `workload` with a memory limit, and `memoryMb × places` has to fit
`slicePercent` of it, or the whole layer. A machine without a layout refuses a budget: whether it fits is
unknown, which is not «it fits». The live `memory.max` is still asked by every run
(`run-envelope-exceeds-slice`).

## Older versions on the same node

A node has its own DevKit and a copy in every project, and they are updated at different times. Before
`settings.json` each setting lay in a file of its own; on macOS those were two folders, so the command
wrote to one and the queue read the other.

- **The move.** The installer of this version, the first `devkit settings` and the first run of a project
  that took this version before its node did, take every older file into `settings.json`. Nothing is judged again, because the node works with these values already. The queue
  keeps its folder, so a run that holds a place or waits for one is not touched. The older texts are kept in
  `settings-before` of the state folder. Until the move a reader refuses with `node-settings-not-moved`; a run
  of an account that may not write the settings of the machine gets the same refusal.
- **What older copies read.** After every change the older files are written from the settings, where each
  copy looks for them. The older place of the profile is a link to `profile.json`.
- **What older copies write.** A stand that a project on an older version registers lands in the older
  file. The next `devkit settings` or installation finds the difference, takes it and says so.
  Such a file is newer than `settings.json`. An older one was left by a change that was killed halfway, and
  is written again. Changes and this comparison wait for each other, so none is taken half done.

New facts become new settings and never new keys of a value: each version reads the settings it knows and
passes the others.

## For a program

`readNodeSettings(directory, take)` reads what `take` picks. Everything else that depends on a setting has
its own reader over it, such as `readNodeRunPolicy` or `readTrafficSwitchNodePolicy`. The schemas, the
descriptions, the older files and the move lie in `packages/sdk/release/src/node/settings/`; the file, the
lock, the journal and the command are those of `stitchkit/program`.
