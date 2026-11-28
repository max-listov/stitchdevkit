import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { readLauncherProgress } from '../src/artifact/launcher-progress.ts';
import {
  exitDatabaseMaintenance,
  markDatabaseMaintenanceActivated,
} from '../src/engine/database-maintenance.ts';
import {
  readDatabaseMaintenanceEvidence,
  updateDatabaseMaintenanceEvidence,
} from '../src/engine/database-maintenance-state.ts';
import { recordMaintenanceProtectedVerification } from '../src/engine/database-maintenance-verification.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import {
  activateStageLog,
  deactivateStageLog,
  StageLog,
} from '../src/engine/stage-log.ts';
import {
  accountStage,
  collectStageOperations,
  markOutage,
  measureProductStep,
  measureStageOperation,
  type StageOperationSpan,
} from '../src/engine/stage-operations.ts';
import { migrateRelease } from '../src/engine/stages/migrate.ts';
import { renderReleaseProgress } from '../src/progress/progress-render.ts';
import { ReleaseProgress } from '../src/progress/progress-stream.ts';
import { stageLogProgress } from '../src/progress/stage-progress.ts';
import { maintenanceFixture } from './database-maintenance-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * A window of a release with a migration that needs it held production down for five minutes,
 * and the stage said `operations: []`, `unaccountedMs: 310522`: everything in the window ran
 * in the engine's own process, and the log and the operator saw one command. Every step of the
 * window is named now, in the stage log as it starts and ends, and in the stage's account.
 */
test('every step of a maintenance window is named as it runs, and the stage accounts for its time', async () => {
  const fixture = await maintenanceFixture({});
  const file = path.join(await tempRoot('maintenance-steps-'), 'log.jsonl');
  const log = new StageLog(file, [], {
    invocationId: '00000000-0000-4000-8000-000000000001',
    attemptId: '00000000-0000-4000-8000-000000000002',
    sha: fixture.options.sha,
  });
  const spans: StageOperationSpan[] = [];
  const startedAtMs = Date.now();
  activateStageLog(log);
  try {
    log.stageStarted('migrate', 'Database migrate', 1);
    const mutation = await collectStageOperations(spans, () =>
      migrateRelease(fixture.options, {}),
    );
    expect(mutation.maintenance?.status).toBe('migrated');
  } finally {
    deactivateStageLog();
    await log.flush();
  }
  const finishedAtMs = Date.now();

  /*
   * The window's steps, each once, in the order they ran, and which of them held production down:
   * admission before the window, nothing admitted twice, no restore point the project declares none of.
   */
  const progress = await readLauncherProgress(file, 0);
  const events = progress.events.filter(
    (event) => event.type === 'step-start' || event.type === 'step-finish',
  );
  expect(
    events
      .filter((event) => event.type === 'step-start')
      .map((event) => [event.text, event.outage]),
  ).toEqual([
    ['process-admission', false],
    ['maintenance-enter', true],
    ['process-stop', true],
    ['backup', true],
    ['verify-backup', true],
    ['quiescence-proof', true],
  ]);
  expect(spans.map((span) => span.id)).toHaveLength(6);

  /* The record of the window times each of its steps. */
  const record = await readDatabaseMaintenanceEvidence(fixture.options);
  for (const id of ['enter', 'quiesce', 'backup', 'verify-backup'])
    expect(record?.operations.find((one) => one.id === id)?.startedAt).toBeString();

  /* Every step finished, and says it passed. */
  expect(
    events
      .filter((event) => event.type === 'step-finish')
      .every((event) => event.outcome === 'passed'),
  ).toBe(true);
  const backup = events.find(
    (event) => event.type === 'step-finish' && event.text === 'backup',
  );
  if (!backup) throw new Error('the backup step finished');
  expect(renderReleaseProgress(stageLogProgress(backup))).toMatch(
    /^ {2}migrate ✓ backup in \d+\.\ds$/,
  );
  const admission = events.find((event) => event.text === 'process-admission');
  if (!admission) throw new Error('the admission step started');
  expect(renderReleaseProgress(stageLogProgress(admission))).toBeNull();

  /* What no named step covers is the stage's own seams, not minutes of a window. */
  const accounted = accountStage({
    stage: { startedAtMs, finishedAtMs },
    operations: spans,
    commands: [],
  });
  /* The stage's account holds each step once, in the order it began, within the stage's time. */
  expect(accounted.operations.map((one) => one.id)).toEqual([
    'process-admission',
    'maintenance-enter',
    'process-stop',
    'backup',
    'verify-backup',
    'quiescence-proof',
  ]);
  expect(
    accounted.operations.reduce((sum, one) => sum + one.durationMs, 0),
  ).toBeLessThanOrEqual(finishedAtMs - startedAtMs);

  /*
   * The window closes, and a fresh protected verification after it keeps the time the window was
   * let go by and the public verification that passed; one that failed is asked again under the
   * same first time. The first time is dated far back, so a rewritten one cannot coincide with it.
   */
  fixture.markTargetRunning();
  await markDatabaseMaintenanceActivated(fixture.options);
  const protectedOptions = ReleaseOptionsSchema.parse({
    ...fixture.options,
    processMode: 'supervisor',
  });
  await recordMaintenanceProtectedVerification(protectedOptions);
  const letGoAt = '2026-01-01T00:00:00.000Z';
  const verifiedRecord = await readDatabaseMaintenanceEvidence(fixture.options);
  if (!verifiedRecord?.verification) throw new Error('the window was verified');
  const verification = (status: 'passed' | 'failed') => ({
    ...verifiedRecord.verification,
    sha: fixture.options.sha,
    protectedAt: letGoAt,
    public: {
      status,
      checkedAt: letGoAt,
      failure: status === 'failed' ? 'the public probe refused' : null,
    },
  });
  await updateDatabaseMaintenanceEvidence(fixture.options, {
    ...verifiedRecord,
    verification: verification('passed'),
  });
  await exitDatabaseMaintenance(fixture.options, {});
  await recordMaintenanceProtectedVerification(protectedOptions);
  const exited = await readDatabaseMaintenanceEvidence(fixture.options);
  expect(exited?.verification).toMatchObject({
    protectedAt: letGoAt,
    public: { status: 'passed' },
  });
  expect(exited?.operations.find((one) => one.id === 'exit')?.startedAt).toBeString();
  if (!exited) throw new Error('the window exited');
  await updateDatabaseMaintenanceEvidence(fixture.options, {
    ...exited,
    verification: verification('failed'),
  });
  await recordMaintenanceProtectedVerification(protectedOptions);
  expect(
    (await readDatabaseMaintenanceEvidence(fixture.options))?.verification,
  ).toMatchObject({
    protectedAt: letGoAt,
    public: { status: 'pending' },
  });
});

/* A step that throws is said to have failed: the operator reads `✗`, never `✓`, during the outage. */
test('a step that fails is shown as failed', async () => {
  const file = path.join(await tempRoot('maintenance-failed-step-'), 'log.jsonl');
  const log = new StageLog(file, [], {
    invocationId: '00000000-0000-4000-8000-000000000007',
    attemptId: '00000000-0000-4000-8000-000000000008',
    sha: 'b'.repeat(40),
  });
  activateStageLog(log);
  try {
    log.stageStarted('migrate', 'Database migrate', 1);
    markOutage(true);
    await expect(
      collectStageOperations([], () =>
        measureStageOperation('backup', async () => {
          throw new Error('pg_dump exited 1');
        }),
      ),
    ).rejects.toThrow('pg_dump exited 1');
  } finally {
    deactivateStageLog();
    await log.flush();
  }
  const finished = (await readLauncherProgress(file, 0)).events.find(
    (event) => event.type === 'step-finish',
  );
  if (!finished) throw new Error('the failed step finished');
  expect(finished.outcome).toBe('failed');
  expect(renderReleaseProgress(stageLogProgress(finished))).toMatch(
    /^ {2}migrate ✗ backup in \d+\.\ds$/,
  );
});

test('a heartbeat names the step the stream fell silent in', async () => {
  const file = path.join(await tempRoot('maintenance-heartbeat-'), 'progress.ndjson');
  const progress = new ReleaseProgress(file, '00000000-0000-4000-8000-000000000003', {
    heartbeatMs: 10,
    write: () => undefined,
  });
  try {
    progress.enter('node');
    progress.record({
      kind: 'step.started',
      stage: 'migrate',
      step: 'verify-backup',
      outage: true,
    });
    /* A step inside it ends; the outer one still runs, and is the one the heartbeat names. */
    progress.record({
      kind: 'step.started',
      stage: 'migrate',
      step: 'verify-backup/restore',
      outage: true,
    });
    progress.record({
      kind: 'step.finished',
      stage: 'migrate',
      step: 'verify-backup/restore',
      durationMs: 5,
      outage: true,
    });
    const heartbeat = async () =>
      (await readFile(file, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .find((event) => event.kind === 'heartbeat');
    await until(
      async () => (await heartbeat()) !== undefined,
      5_000,
      'the stream answered its silence with a heartbeat',
    );
    expect(await heartbeat()).toMatchObject({
      kind: 'heartbeat',
      stage: 'migrate',
      step: 'verify-backup',
    });
  } finally {
    progress.dispose();
  }
});

/*
 * A step's record is JSON in the stage log, and the log redacts every value of the release's
 * environment. Redacting the serialised record would replace a value that spells `true` inside it,
 * and the steps of the window — the ones with `"outage":true` — would vanish from the operator's
 * view. The engine's own step names are written as they are, whatever a value spells, and only the
 * name a product gives its step is redacted, the same in the stage log and in the stage's account.
 */
test('a step keeps its record whatever the secrets spell, and the outage is its own attempt', async () => {
  const root = await tempRoot('maintenance-step-redaction-');
  const identity = (attempt: string) => ({
    invocationId: '00000000-0000-4000-8000-000000000004',
    attemptId: attempt,
    sha: 'a'.repeat(40),
  });
  const file = path.join(root, 'log.jsonl');
  const log = new StageLog(
    file,
    [
      'true',
      'false',
      '3000',
      'stage',
      'start',
      'finish',
      'main',
      'backup',
      'dump-secret',
    ],
    identity('00000000-0000-4000-8000-000000000005'),
  );
  activateStageLog(log);
  const spans: StageOperationSpan[] = [];
  try {
    log.stageStarted('migrate', 'Database migrate', 1);
    markOutage(true);
    await collectStageOperations(spans, async () => {
      await measureStageOperation('maintenance-enter', () =>
        measureProductStep('dump-secret-copy', async () => undefined),
      );
      await measureStageOperation('backup', async () => undefined);
    });
  } finally {
    deactivateStageLog();
    await log.flush();
  }
  const steps = (await readLauncherProgress(file, 0)).events.filter(
    (event) => event.type === 'step-start' || event.type === 'step-finish',
  );
  expect(steps.map((event) => [event.type, event.text, event.outage])).toEqual([
    ['step-start', 'maintenance-enter', true],
    ['step-start', 'maintenance-enter/[redacted]-copy', true],
    ['step-finish', 'maintenance-enter/[redacted]-copy', true],
    ['step-finish', 'maintenance-enter', true],
    ['step-start', 'backup', true],
    ['step-finish', 'backup', true],
  ]);
  expect(await readFile(file, 'utf8')).not.toContain('dump-secret');
  /* The stage's account, which the attempt and its receipt keep, holds the same names. */
  expect(spans.map((span) => span.id)).toEqual([
    'maintenance-enter/[redacted]-copy',
    'maintenance-enter',
    'backup',
  ]);

  /* The window that attempt left open is not the next attempt's: its steps are not an outage. */
  const nextFile = path.join(root, 'next.jsonl');
  const next = new StageLog(
    nextFile,
    [],
    identity('00000000-0000-4000-8000-000000000006'),
  );
  activateStageLog(next);
  try {
    next.stageStarted('migrate', 'Database migrate', 1);
    await collectStageOperations([], () =>
      measureStageOperation('backup', async () => undefined),
    );
  } finally {
    deactivateStageLog();
    await next.flush();
  }
  const nextSteps = (await readLauncherProgress(nextFile, 0)).events.filter(
    (event) => event.type === 'step-start',
  );
  expect(nextSteps.map((event) => event.outage)).toEqual([false]);
});
