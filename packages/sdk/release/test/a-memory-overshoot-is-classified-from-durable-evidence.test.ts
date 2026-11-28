import { expect, test } from 'bun:test';
import {
  workloadJournalArguments,
  workloadOomKillEvidence,
} from '../src/run/workload/oom-evidence.ts';

/*
 * A memory overshoot is the one ending the guard cannot record itself: the workload scope
 * runs with `OOMPolicy=kill`, so the kernel takes the whole cgroup, guard included, and the
 * guard's `<manifest>.exit` is never written. The classification then comes from outside the
 * scope, and systemd's `Result` is not a durable source — measured, a `kill` scope reports
 * `oom-kill` only while deactivating and settles to `success`, so a reader that loses the race
 * calls a real overshoot unavailable and the whole gate flakes. The unit's journal keeps the
 * record, so it is the evidence that must be believed.
 */
test('a guard that never wrote its outcome is an overshoot only with OOM evidence', () => {
  /* The durable record stays after the property is gone. */
  expect(
    workloadOomKillEvidence(
      "devkit-workload-x.scope: Failed with result 'oom-kill'.",
      'success',
    ),
  ).toBe(true);
  expect(
    workloadOomKillEvidence(
      'devkit-workload-x.scope: A process of this unit has been killed by the OOM killer.',
      '',
    ),
  ).toBe(true);
  /* Inside its window the transient property is still a witness. */
  expect(workloadOomKillEvidence('', 'oom-kill')).toBe(true);
  /* Negative controls: a signal death with no OOM evidence is not an overshoot. */
  expect(
    workloadOomKillEvidence(
      "devkit-workload-x.scope: Failed with result 'signal'.",
      'success',
    ),
  ).toBe(false);
  expect(workloadOomKillEvidence('', 'success')).toBe(false);
  expect(workloadOomKillEvidence('', '')).toBe(false);
});

test('the journal is read under the manager that ran the unit', () => {
  expect(workloadJournalArguments('run.scope', 'user')[0]).toBe('--user-unit');
  expect(workloadJournalArguments('run.scope', 'system')[0]).toBe('--unit');
});
