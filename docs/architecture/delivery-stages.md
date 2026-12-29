---
title: Stages of a delivery
description: How the time from a finished change to the installed product is recorded as one delivery, split into stages that add up to it, and compared with the earlier deliveries
type: architecture
status: active
created: 2026-12-28 22:14 +04:00
updated: 2026-12-29 03:39 +04:00
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5.6
    at: 2026-12-28 22:14 +04:00
---

# Stages of a delivery

A delivery is the time from the start until a product is installed on a machine. The run history knows each
run by itself. A delivery ties the runs together and says where the time between them went.

```bash
devkit delivery start app --machine laptop --label app-build --label app-tests --label app-install
devkit delivery start app --first    # and its runs go before the others until it ends
devkit delivery show app             # its stages beside the earlier deliveries, and the biggest loss
devkit delivery end app --build 214  # it is installed
devkit delivery stop app --reason "the disk is full"   # it broke off
```

The way is the same for a desktop application, a phone, a server and a site: a product and a machine are
names, and nothing about them is declared in DevKit.

## Which runs belong to it

| A run belongs to the delivery when | How it is said |
|---|---|
| it has one of the labels of the delivery, and its project | `--label` of `devkit delivery start` |
| it names the delivery | `devkit run --delivery <product>`, any number of times |
| it was started inside such a run | nothing to say |

- A run that names a delivery belongs to no other by its label.
- A run that names a product nobody is delivering goes on, says so, and is recorded without it.
- `--label` and `--machine` stay as they were in the last delivery of the product. `start` names a label no
  kept run has, because a misspelt one leaves its runs out.
- Run the installation as `devkit run --kind release` too. A step outside `devkit run` leaves no record, and its
  time is told as a pause.

## Going first

`devkit delivery start <product> --first` puts the runs of the delivery before those of others in the line of the
machine: for a common place, for a resource named with `--needs`, and for the place of short runs.

- It is for the runs that name the delivery, `devkit run --delivery <product>`. A run it has by a label alone waits
  in turn.
- It ends with the delivery, whichever way that ends, for the runs that wait already too. The next delivery says
  `--first` again: labels and the machine are remembered, this is not.
- A run of others that waited longer than the setting `delivery-wait-limit`, 20 minutes unless set, takes the next
  place before the delivery. A held place is never taken away, and a person's word stands above the delivery.
- It is a right on the machine that keeps the delivery. A run on another machine that names the delivery by its
  `id` waits there in turn.

The order itself is described in
[shared-run-admission.md](./shared-run-admission.md#a-delivery-goes-first).

## The stages

Every instant of a delivery belongs to one stage, so the stages add up to its time exactly.

| Stage | What it is |
|---|---|
| `queue` | a run waited for its place, and no run of the delivery worked |
| `build` | a run of the kind `build` |
| `first-pass` | a check for the first time in this delivery |
| `repeat-after-red` | a check whose last judged run in this delivery failed |
| `repeat` | a check that ran again though it was not red: the code changed, or the run was stopped |
| `install` | a run of the kind `release` |
| `pause` | nothing of the delivery ran or waited |

- Runs of every other kind are checks. They are told apart by label, and by step when the steps say which of them
  failed: a repeat takes the red parts and also the parts nobody had got to.
- Of runs beside each other the one that ends last has the time, because it is the one that was waited for.
  `spentMs` counts each of them, so it is what was spent and not how long it took.
- A run inside another takes its time from it: a compiler run inside an installation is `build`.

Instants are shown in the time zone of the owner file (`~/.config/devkit/owner.json`), or of the machine without one;
the JSON keeps UTC. An installed delivery is compared with the installed one before it: how much longer or shorter it was, and the stage
that changed the most. `devkit delivery end` says it to whoever ends the delivery.

The biggest loss is the stage that lost the most. Waiting, repeats and pauses are lost whole. A build, a first
pass and an install lose what they took over the shortest one of the earlier installed deliveries.

## Whom it waited for

`queue` says how long the delivery stood in line, and `waiting` says behind whom. The three parts add up to the
stage exactly.

| Part | What it is |
|---|---|
| `ownMs` | only runs of the delivery were in the way, or none was and the run took that long to begin |
| `othersMs` | at least one run that is not of the delivery was in the way: without it the wait would have been over |
| `unknownMs` | nobody can say: an earlier DevKit kept the run, or the memory of the machine was short with no run beside it |

- `others[]` names them, the longest first: project, label, the `resource` it held or `null` for a place, and the
  time. Two that were in the way at once are counted each. Without a label it was held outside the line.
- In the way is who holds the resource or a place, and for a place that is free, the run before this one.
- `waiting` is `null` for a delivery that ended before DevKit kept this: not known, and not zero.

`devkit delivery show` has them as lines under the time in line, and names the others below the table. Each run keeps
what it waited for as `waited` in `devkit run history --json`.

## How it ends

| What happened | State |
|---|---|
| `devkit delivery end`, or `devkit task delivered --from` for the same product and machine | `installed` |
| `devkit delivery stop` | `broken-off`, with the reason |
| nobody ended it, and nothing of it has run for twelve hours | `broken-off`, up to the last sign of it |

A delivery that went silent can still be ended. A second delivery of a product to a machine is refused while one
is open. `devkit task delivered` ends one with the build and the time its installer says
([task-cards.md](./task-cards.md#what-is-installed)).

`--since` and `--at` take past instants, so a delivery that is over can be recorded from the runs the node still
has. The stages are kept with the delivery when it ends: the runs themselves are dropped after 90 days.

Each machine keeps the runs it ran. The delivery is recorded where the product is installed, and the runs another
machine ran for it are passed when it ends:

```bash
devkit run history --json --limit 2000 > there.json        # on the other machine
devkit delivery end app --build 214 --runs there.json
```

They are chosen by label as the others are. A run there may name the delivery by its `id` instead of the product.

## For a program

Every command prints `node-deliveries/v1` with `--json`. A program on the machine reads the same through
`readNodeDeliveries({ project, product, machine, limit })` from `stitchdevkit/release/run-observation`:

- `state`, `startedAt`, `endedAt`, `durationMs`, `build`, `reason`;
- `stages[]` with `durationMs`, `spentMs`, `runs` and the label that took the `longest`;
- `spans[]`, the same time in order: a stage, its run and its two ends, without gaps;
- `biggestLoss`, or `null`;
- `goesFirst`, and `waiting` with `ownMs`, `othersMs`, `unknownMs` and `others[]`.

An open delivery is told as it stands now, with the runs that go on and those that wait in the line by label.
`unreadable` names the files another version wrote. The node keeps the last hundred deliveries of a product to a
machine in `history/deliveries` of its run records.
