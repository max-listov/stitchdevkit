import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { recoverFailedActivation } from '../src/engine/activation-recovery.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  type ReleaseRecoveryReason,
  ReleaseRecoveryReasonSchema,
} from '../src/engine/recovery-reason.ts';
import type { ReleaseActivationAttempt } from '../src/managed-application/application-activation-attempt.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationEvidenceSchema,
} from '../src/process/process-activation.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * `manual-required` is a state; the reason is what a program reading the result acts on.
 * Every way activation recovery stops is enumerated here with the reason it must name, and
 * every pair of declared policies is run with and without database changes.
 */

type Policy = 'rollback' | 'manual';

const previousSha = 'b'.repeat(40);

async function options(withoutDatabaseChanges: Policy, withDatabaseChanges: Policy) {
  const fixture = await createReleaseFixture();
  return ReleaseOptionsSchema.parse({
    ...fixture.options,
    project: boundReleaseProject({
      ...fixture.project,
      recovery: { verificationFailure: { withoutDatabaseChanges, withDatabaseChanges } },
    }),
  });
}

function attempt(sha: string): ReleaseActivationAttempt {
  return {
    invocationId: null,
    attemptId: randomUUID(),
    activationId: randomUUID(),
    sha,
    purpose: 'activation',
  };
}

function unfinished(progress: {
  predecessorStop?: 'not-attempted' | 'attempted';
  candidateStart: 'not-attempted' | 'attempted' | 'observed' | 'unknown';
  currentSwitch: 'not-attempted' | 'attempted' | 'completed' | 'unknown';
}): ProcessActivationEvidence {
  return ProcessActivationEvidenceSchema.parse({
    /* Version 1: the recovery reads only progress and stops, not an activation-set identity. */
    schemaVersion: 1,
    planDigest: 'a'.repeat(64),
    activatedAt: '2026-10-13T00:00:00.000Z',
    selectedProcesses: [],
    actions: {},
    bindings: {},
    before: {},
    after: {},
    operations: [],
    progress: { ...progress, activationCompleted: false },
  });
}

/** The engine's restore paths, answered: `ok` restores, `fails` throws, `never` must not be asked. */
function seams(outcome: 'ok' | 'fails' | 'never') {
  const asked: string[] = [];
  const answer = async (name: string) => {
    asked.push(name);
    if (outcome === 'never') throw new Error(`${name} must not run`);
    if (outcome === 'fails') throw new Error(`${name} failed`);
  };
  return {
    asked,
    privateEnvironment: {},
    restore: async () => answer('restore'),
    restoreInitial: async () => {
      await answer('restore-initial');
      return true;
    },
  };
}

describe('activation recovery under each pair of declared policies', () => {
  const pairs: Array<[Policy, Policy]> = [
    ['rollback', 'rollback'],
    ['rollback', 'manual'],
    ['manual', 'rollback'],
    ['manual', 'manual'],
  ];
  for (const [without, withChanges] of pairs)
    for (const databaseChanged of [false, true]) {
      const policy = databaseChanged ? withChanges : without;
      test(`without=${without} with=${withChanges}, database ${databaseChanged ? 'changed' : 'unchanged'}`, async () => {
        const release = await options(without, withChanges);
        const seam = seams(policy === 'rollback' ? 'ok' : 'never');
        const outcome = await recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: release.sha,
          databaseChanged,
          activationAttempt: attempt(release.sha),
          ...seam,
        });
        if (policy === 'rollback') {
          /* The rollback runs, and its result says nothing that would make database changes look undone. */
          expect(outcome).toEqual({
            recovery: 'rolled-back',
            reasons: [],
            steps: [],
            failures: [],
          });
          expect(seam.asked).toEqual(['restore']);
        } else {
          expect(outcome.recovery).toBe('manual-required');
          expect(outcome.reasons).toEqual(['recovery-policy-manual']);
          expect(seam.asked).toEqual([]);
        }
      });
    }
});

describe('every way activation recovery stops at manual-required names its reason', () => {
  const cases: Array<{
    name: string;
    reason: ReleaseRecoveryReason;
    run: () => Promise<Awaited<ReturnType<typeof recoverFailedActivation>>>;
  }> = [
    {
      name: 'candidate never started, database changed',
      reason: 'database-changes-block-rollback',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: previousSha,
          databaseChanged: true,
          activationAttempt: attempt(release.sha),
          processActivation: unfinished({
            predecessorStop: 'not-attempted',
            candidateStart: 'not-attempted',
            currentSwitch: 'not-attempted',
          }),
          ...seams('never'),
        });
      },
    },
    {
      name: 'candidate never started, predecessor stop wave incomplete',
      reason: 'candidate-not-started-stop-incomplete',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: previousSha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          processActivation: unfinished({
            predecessorStop: 'attempted',
            candidateStart: 'not-attempted',
            currentSwitch: 'not-attempted',
          }),
          ...seams('never'),
        });
      },
    },
    {
      name: 'candidate started, activation unfinished',
      reason: 'activation-unfinished',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: previousSha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          processActivation: unfinished({
            predecessorStop: 'attempted',
            candidateStart: 'attempted',
            currentSwitch: 'attempted',
          }),
          ...seams('never'),
        });
      },
    },
    {
      name: 'initial release, policy manual',
      reason: 'recovery-policy-manual',
      run: async () => {
        const release = await options('manual', 'manual');
        return recoverFailedActivation({
          options: release,
          previousSha: null,
          activeAfterFailure: release.sha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          ...seams('never'),
        });
      },
    },
    {
      name: 'initial release, database changed under a rollback policy',
      reason: 'database-changes-block-rollback',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha: null,
          activeAfterFailure: release.sha,
          databaseChanged: true,
          activationAttempt: attempt(release.sha),
          ...seams('never'),
        });
      },
    },
    {
      name: 'initial release, predecessor restoration failed',
      reason: 'initial-restoration-failed',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha: null,
          activeAfterFailure: release.sha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          ...seams('fails'),
        });
      },
    },
    {
      name: 'retained predecessor, policy manual',
      reason: 'recovery-policy-manual',
      run: async () => {
        const release = await options('manual', 'manual');
        return recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: release.sha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          ...seams('never'),
        });
      },
    },
    {
      name: 'retained predecessor, rollback did not complete',
      reason: 'rollback-incomplete',
      run: async () => {
        const release = await options('rollback', 'rollback');
        return recoverFailedActivation({
          options: release,
          previousSha,
          activeAfterFailure: release.sha,
          databaseChanged: false,
          activationAttempt: attempt(release.sha),
          ...seams('fails'),
        });
      },
    },
  ];

  for (const { name, reason, run } of cases)
    test(name, async () => {
      const outcome = await run();
      expect(outcome.recovery).toBe('manual-required');
      expect(outcome.reasons).toEqual([reason]);
      expect(outcome.steps.length).toBeGreaterThan(0);
    });

  test('the six reasons activation recovery can give are all reached above', () => {
    const reached = new Set(cases.map((item) => item.reason));
    const activationReasons: ReleaseRecoveryReason[] = [
      'activation-unfinished',
      'candidate-not-started-stop-incomplete',
      'database-changes-block-rollback',
      'initial-restoration-failed',
      'recovery-policy-manual',
      'rollback-incomplete',
    ];
    expect([...reached].sort()).toEqual(activationReasons.sort());
    for (const value of reached)
      expect(ReleaseRecoveryReasonSchema.parse(value)).toBe(value);
  });

  /*
   * The type makes a new `manual-required` path name a reason; this makes it be listed above.
   * Seven places in the source give up (the initial-release one names one of two reasons),
   * reaching the eight cases. A new place changes the count and this goes red until a case
   * for it is added.
   */
  test('the source gives up in exactly the places enumerated here', async () => {
    const source = await readFile(
      path.join(import.meta.dir, '../src/engine/activation-recovery.ts'),
      'utf8',
    );
    const places =
      (source.match(/\brequireManualRecovery\(/g)?.length ?? 0) +
      (source.match(/\bmanual\('/g)?.length ?? 0);
    expect(places).toBe(7);
    expect(cases).toHaveLength(8);
  });
});
