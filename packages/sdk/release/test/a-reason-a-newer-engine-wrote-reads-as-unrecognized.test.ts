import { expect, test } from 'bun:test';
import { z } from 'zod';
import {
  RecordedRecoveryReasonSchema,
  ReleaseRecoveryReasonSchema,
} from '../src/engine/recovery-reason.ts';

/*
 * A rollback runs the runner of an older release, which reads attempts a newer engine wrote.
 * A reason added after it must not make the attempt unreadable — an attempt that does not parse
 * is one cleanup stops pinning — so it reads as `unrecognized`, while writing keeps the list.
 */

test('a known reason reads as itself and an unknown one as unrecognized', () => {
  const recorded = z.array(RecordedRecoveryReasonSchema);
  expect(
    recorded.parse([
      'rollback-incomplete',
      'a-reason-from-a-later-engine',
      'activation-unfinished',
    ]),
  ).toEqual(['rollback-incomplete', 'unrecognized', 'activation-unfinished']);
});

test('writing still takes only the closed list', () => {
  expect(ReleaseRecoveryReasonSchema.safeParse('unrecognized').success).toBe(false);
  expect(
    ReleaseRecoveryReasonSchema.safeParse('a-reason-from-a-later-engine').success,
  ).toBe(false);
});
