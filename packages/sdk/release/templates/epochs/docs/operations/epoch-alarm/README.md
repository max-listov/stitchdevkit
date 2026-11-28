---
title: Epoch slice alarm
description: An optional daily timer that decides from the journal whether a slice is due and calls the project's notification; it starts neither an audit nor an LLM.
type: architecture
status: active
---

# Epoch slice alarm

The alarm reminds that an epoch slice is due. It **never runs an audit and never starts an LLM**:
the audit is made by an agent on the owner's word ([`../production-audit.md`](../production-audit.md)).

## How "due" is decided

Once a day `epoch-alarm.timer` starts `epoch-alarm.service`, which runs `epoch-alarm.sh`. The script
asks the journal, and only the journal:

```bash
devkit-quality epochs . --due
```

| Exit code | Meaning | What the script does |
|---|---|---|
| 0 | not due yet | nothing |
| 10 | due | calls the notification command; once delivered, the script exits with 0 |
| 2 | the journal cannot be read or there is no active epoch | calls the notification and exits with 2 |

The due date is counted **from the last slice in the journal**: the `cadence` from the last slice
(or from the start of the epoch while there are no slices), but not before `auditNotBefore`. The
timer is not a calendar of slices: one miss does not shift the schedule, and an early slice honestly
moves it on. The host journal is not needed — the script runs wherever the project checkout is.

**Silence is the only real failure.** So exit code 2 is reported as well, and if the report cannot
be delivered, the script exits with the notifier's exit code and writes the check's answer to
stderr: the unit shows in `systemctl --failed`.

## The notification command

It belongs to the project: an executable that receives the text as one argument and delivers it to
the project's observing agent, or to the owner directly when there is none. Name it in the unit's
`EPOCH_NOTIFY_COMMAND`.

## Installation

1. Copy `epoch-alarm.service` and `epoch-alarm.timer` to `/etc/systemd/system/`.
2. In `epoch-alarm.service` replace `/path/to/project` with the root of the checkout, and add the
   directories of `bun` and of the notification command to `Environment=PATH=...`: systemd has its
   own PATH, and what works from an interactive shell may not be found from a timer.
3. Name your command in `EPOCH_NOTIFY_COMMAND`.
4. Run `systemctl daemon-reload && systemctl enable --now epoch-alarm.timer`.
5. Check the path to the check: `systemctl start epoch-alarm.service`, then
   `journalctl -u epoch-alarm.service`. Exit code 0 means "not due" and proves no delivery.
6. Check the delivery from the systemd environment without waiting for the due date:
   `systemd-run --wait --collect <notification command> "alarm check"`.
