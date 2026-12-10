import type { RunEnvelopeManager } from '../envelope-stop.ts';

/** A user manager's units are journalled under `_SYSTEMD_USER_UNIT`, which `--unit` does not read. */
export function workloadJournalArguments(
  unit: string,
  manager: RunEnvelopeManager,
): string[] {
  return [
    manager === 'user' ? '--user-unit' : '--unit',
    unit,
    '--no-pager',
    '-o',
    'cat',
    '--lines=80',
    '--boot',
  ];
}

/**
 * The durable OOM evidence for a unit whose guard could not record its own outcome: the
 * unit's journal record, or — only inside the window in which it is still set — systemd's
 * `Result`. Pure, so the classification is pinned without a host: the journal record outlives
 * the scope while `Result` does not (measured on a `kill` scope, `oom-kill` settles to
 * `success` once the unit is terminal). systemd has worded the kill line two ways: `A process of
 * this unit has been killed by the OOM killer.` and, in systemd 259+, `The kernel OOM killer
 * killed some processes in this unit.`
 */
export function workloadOomKillEvidence(
  journalText: string,
  systemdResult: string,
): boolean {
  if (
    /failed with result 'oom-kill'|killed by the OOM killer|OOM killer killed some processes/i.test(
      journalText,
    )
  )
    return true;
  return systemdResult === 'oom-kill';
}
