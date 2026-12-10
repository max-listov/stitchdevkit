import { describe, expect, test } from 'bun:test';
import { observeProcessInstance } from 'stitchkit/process';
import {
  computeRunPlanDigest,
  RUN_PROGRESS_HISTORY_SCHEMA,
  RUN_PROGRESS_SCHEMA,
} from '../../src/run-progress-contract.ts';
import {
  writeRunProgressFile,
  writeRunProgressHistory,
} from '../../src/run-progress-files.ts';
import { pauseStandsForRun } from '../src/node/memory/stand-pause.ts';
import { readNodeMemoryPauses } from '../src/run/node-memory-pauses.ts';
import {
  createIsolatedManagedNode,
  memorySystemd,
  POLICY,
} from './stand-pauses-cli-harness.ts';

describe('stand pause ETA resolution', () => {
  test('computes expectedReturnAt from live run-progress previousSuccess and clears it after return', async () => {
    const node = await createIsolatedManagedNode();
    const admissionId = '44444444-4444-4444-8444-444444444444';
    const fake = memorySystemd(['dev-frontend.service']);
    const session = await pauseStandsForRun({
      memory: POLICY,
      systemd: fake.systemd,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId,
        label: 'full-gates',
        project: 'demo-app',
        kind: 'gate',
      },
    });

    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const startedAt = '2026-12-03T05:00:00.000Z';
    const now = new Date('2026-12-03T05:01:00.000Z');
    const planSteps = [
      { name: 'check', wave: 1 },
      { name: 'test', wave: 2 },
    ];
    await writeRunProgressFile(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_SCHEMA,
        process: own.instance,
        progress: {
          id: admissionId,
          parentId: null,
          admissionId,
          namedRunId: null,
          scope: null,
          project: 'demo-app',
          label: 'full-gates',
          kind: 'gate',
          pid: process.pid,
          planDigest: computeRunPlanDigest('gate', planSteps),
          status: 'running',
          startedAt,
          updatedAt: now.toISOString(),
          finishedAt: null,
          durationMs: null,
          totalSteps: 2,
          totalWaves: 2,
          completedSteps: 1,
          currentStep: {
            name: 'test',
            number: 2,
            of: 2,
            wave: 2,
            startedAt: '2026-12-03T05:00:30.000Z',
          },
          failedStep: null,
          steps: [
            {
              name: 'check',
              number: 1,
              wave: 1,
              status: 'passed',
              startedAt,
              finishedAt: '2026-12-03T05:00:30.000Z',
              durationMs: 30_000,
            },
            {
              name: 'test',
              number: 2,
              wave: 2,
              status: 'running',
              startedAt: '2026-12-03T05:00:30.000Z',
              finishedAt: null,
              durationMs: null,
            },
          ],
          previousSuccess: {
            completedAt: '2026-12-03T04:00:00.000Z',
            totalDurationMs: 120_000,
            steps: [
              { name: 'check', wave: 1, durationMs: 30_000 },
              { name: 'test', wave: 2, durationMs: 90_000 },
            ],
          },
        },
      },
      'private',
    );

    const activeSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
      now: () => now,
    });
    expect(activeSnapshot.status).toBe('ok');
    if (activeSnapshot.status === 'ok') {
      /* Step 'test' ran 30s of 90s => 60s remaining from 05:01:00 => 05:02:00. */
      expect(activeSnapshot.pauses[0]).toMatchObject({
        state: 'active',
        expectedDurationMs: 120_000,
        expectedReturnAt: '2026-12-03T05:02:00.000Z',
      });
    }

    await session.restore();
    const returnedSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
      now: () => now,
    });
    expect(returnedSnapshot.status).toBe('ok');
    if (returnedSnapshot.status === 'ok') {
      expect(returnedSnapshot.pauses[0]?.state).toBe('returned');
      expect(returnedSnapshot.pauses[0]?.expectedDurationMs).toBeNull();
      expect(returnedSnapshot.pauses[0]?.expectedReturnAt).toBeNull();
    }
  });

  test('falls back to run-progress/history by project and kind, ignores zero-duration entries, and refuses ambiguous multi-kind history', async () => {
    const node = await createIsolatedManagedNode();
    const fake = memorySystemd(['dev-frontend.service']);
    const gateSteps = [{ name: 'gate', wave: 1 }];
    const zeroSteps = [{ name: 'noop', wave: 1 }];
    const testSteps = [{ name: 'unit', wave: 1 }];

    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'demo-app',
        planDigest: computeRunPlanDigest('gate', gateSteps),
        kind: 'gate',
        completedAt: '2026-12-03T04:00:00.000Z',
        totalDurationMs: 180_000,
        steps: [{ name: 'gate', wave: 1, durationMs: 180_000 }],
      },
      'private',
    );
    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'demo-app',
        planDigest: computeRunPlanDigest('gate', zeroSteps),
        kind: 'gate',
        completedAt: '2026-12-03T05:00:00.000Z',
        totalDurationMs: 0,
        steps: [{ name: 'noop', wave: 1, durationMs: 0 }],
      },
      'private',
    );

    /* Case 1: explicit kind matches non-zero gate history and ignores newer 0 ms entry. */
    const sessionGate = await pauseStandsForRun({
      memory: POLICY,
      systemd: fake.systemd,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId: null,
        label: 'gate-run',
        project: 'demo-app',
        kind: 'gate',
      },
    });
    const gateSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
    });
    expect(gateSnapshot.status).toBe('ok');
    if (gateSnapshot.status === 'ok') {
      const pause = gateSnapshot.pauses[0];
      expect(pause?.expectedDurationMs).toBe(180_000);
      expect(pause?.expectedReturnAt).toBe(
        new Date(Date.parse(pause?.pausedAt ?? '') + 180_000).toISOString(),
      );
    }
    await sessionGate.restore();

    /* Case 2: kind is null, single unique kind exists -> unambiguous ETA succeeds. */
    const sessionSingleKind = await pauseStandsForRun({
      memory: POLICY,
      systemd: fake.systemd,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId: null,
        label: 'unnamed-kind-run',
        project: 'demo-app',
        kind: null,
      },
    });
    const singleKindSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
    });
    expect(singleKindSnapshot.status).toBe('ok');
    if (singleKindSnapshot.status === 'ok') {
      expect(singleKindSnapshot.pauses[0]?.expectedDurationMs).toBe(180_000);
    }

    /* Case 3: add a second kind ('test') for the same project -> kind === null is now ambiguous -> null ETA. */
    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'demo-app',
        planDigest: computeRunPlanDigest('test', testSteps),
        kind: 'test',
        completedAt: '2026-12-03T04:30:00.000Z',
        totalDurationMs: 60_000,
        steps: [{ name: 'unit', wave: 1, durationMs: 60_000 }],
      },
      'private',
    );
    const ambiguousSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
    });
    expect(ambiguousSnapshot.status).toBe('ok');
    if (ambiguousSnapshot.status === 'ok') {
      expect(ambiguousSnapshot.pauses[0]?.expectedDurationMs).toBeNull();
      expect(ambiguousSnapshot.pauses[0]?.expectedReturnAt).toBeNull();
    }
    await sessionSingleKind.restore();
  });

  test('disambiguates multi-kind history via live root.kind when context.kind is null and filters reasons to remaining pause.stands', async () => {
    const node = await createIsolatedManagedNode();
    const fake = memorySystemd(['dev-frontend.service', 'dev-backend.service']);
    const admissionId = '88888888-8888-4888-8888-888888888888';
    const gateSteps = [{ name: 'gate', wave: 1 }];
    const testSteps = [{ name: 'unit', wave: 1 }];

    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'demo-app',
        planDigest: computeRunPlanDigest('gate', gateSteps),
        kind: 'gate',
        completedAt: '2026-12-03T04:00:00.000Z',
        totalDurationMs: 240_000,
        steps: [{ name: 'gate', wave: 1, durationMs: 240_000 }],
      },
      'private',
    );
    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'demo-app',
        planDigest: computeRunPlanDigest('test', testSteps),
        kind: 'test',
        completedAt: '2026-12-03T04:30:00.000Z',
        totalDurationMs: 60_000,
        steps: [{ name: 'unit', wave: 1, durationMs: 60_000 }],
      },
      'private',
    );

    const session = await pauseStandsForRun({
      memory: POLICY,
      systemd: fake.systemd,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId,
        label: 'live-kind-run',
        project: 'demo-app',
        kind: null,
      },
    });

    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const startedAt = '2026-12-03T05:00:00.000Z';
    const now = new Date('2026-12-03T05:00:10.000Z');
    await writeRunProgressFile(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_SCHEMA,
        process: own.instance,
        progress: {
          id: admissionId,
          parentId: null,
          admissionId,
          namedRunId: null,
          scope: null,
          project: 'demo-app',
          label: 'live-kind-run',
          kind: 'gate',
          pid: process.pid,
          planDigest: computeRunPlanDigest('gate', gateSteps),
          status: 'running',
          startedAt,
          updatedAt: now.toISOString(),
          finishedAt: null,
          durationMs: null,
          totalSteps: 1,
          totalWaves: 1,
          completedSteps: 0,
          currentStep: { name: 'gate', number: 1, of: 1, wave: 1, startedAt },
          failedStep: null,
          steps: [
            {
              name: 'gate',
              number: 1,
              wave: 1,
              status: 'running',
              startedAt,
              finishedAt: null,
              durationMs: null,
            },
          ],
          previousSuccess: null,
        },
      },
      'private',
    );

    const liveDisambiguated = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
      now: () => now,
    });
    expect(liveDisambiguated.status).toBe('ok');
    if (liveDisambiguated.status === 'ok') {
      expect(liveDisambiguated.pauses[0]?.expectedDurationMs).toBe(240_000);
    }

    /* Operator manually starts dev-frontend.service; restore narrows pause.stands to ['dev-backend.service']. */
    fake.online.add('dev-frontend.service');
    await session.restore();
    const narrowedSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
      now: () => now,
    });
    expect(narrowedSnapshot.status).toBe('ok');
    if (narrowedSnapshot.status === 'ok') {
      expect(narrowedSnapshot.pauses[0]?.stands).toEqual(['dev-backend.service']);
      expect(narrowedSnapshot.pauses[0]?.reasons).toEqual({
        'dev-backend.service': 'dev API holds 1 GiB',
      });
    }
  });
});
