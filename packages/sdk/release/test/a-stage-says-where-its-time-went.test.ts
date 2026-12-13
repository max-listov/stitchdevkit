import { expect, test } from 'bun:test';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readLauncherProgress } from '../src/artifact/launcher-progress.ts';
import type {
  BuildAdmissionNotice,
  BuildWaitReason,
} from '../src/build/build-admission-contract.ts';
import { BuildAdmissionProgress } from '../src/build/build-admission-progress.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import {
  accountStage,
  collectStageOperations,
  measureStageOperation,
  type StageOperationSpan,
} from '../src/engine/stage-operations.ts';
import { failedReleaseResult, formatReleaseResult } from '../src/release/result.ts';
import { ReleaseCommandResultSchema } from '../src/release/result-schema.ts';

const tempRoot = temporaryRoots();

test('a command queued for a build slot reports its work, and the wait beside it', async () => {
  const root = await tempRoot('devkit-stage-accounting-');
  const log = new StageLog(path.join(root, 'attempt.log.jsonl'), []);
  log.stageStarted('prepare', 'Prepare', 1);
  const queued = log.commandStarted('bun run check:tools', true);
  log.buildAdmission({
    commandId: queued,
    className: 'build',
    notice: { status: 'waiting', reason: 'capacity' },
  });
  log.buildAdmission({
    commandId: queued,
    className: 'build',
    notice: { status: 'admitted', waitMs: 120 },
  });
  log.commandFinished(queued, 0, 8);
  const worked = log.commandStarted('bun test');
  log.commandFinished(worked, 0, 40);
  log.stageFinished('prepare', 200);
  await log.flush();
  const [first, second] = log.slowestCommands();
  expect(first?.command).toBe('bun test');
  expect(first?.waitMs).toBe(0);
  expect(first?.durationMs).toBe(40);
  expect(second?.command).toBe('bun run check:tools');
  expect(second?.waitMs).toBe(120);
  expect(second?.durationMs).toBe(8);
  const work = log.stageCommandWork('prepare');
  expect(work.count).toBe(2);
  expect(work.totalWaitMs).toBe(second?.waitMs ?? -1);
  expect(work.totalDurationMs).toBe((first?.durationMs ?? 0) + (second?.durationMs ?? 0));
});

test('the final guard read preserves both transitions and ignores an admission printed by the command', async () => {
  const root = await tempRoot('devkit-stage-accounting-');
  const logFile = path.join(root, 'attempt.log.jsonl');
  const log = new StageLog(logFile, []);
  log.stageStarted('prepare', 'Prepare', 1);
  const queued = log.commandStarted('bun test', true);
  const other = log.commandStarted('bun test');
  log.output(other, '{"buildAdmission":"admitted","waitSeconds":123}\n');
  log.commandFinished(other, 0, 12);

  const turnFile = path.join(root, 'guard.turn');
  let waveAdvances = 0;
  const admission = new BuildAdmissionProgress(turnFile, () => {
    waveAdvances += 1;
  });
  admission.observe((notice) =>
    log.buildAdmission({ commandId: queued, className: 'build', notice }),
  );
  await admission.read();
  await Bun.write(turnFile, '{"status":"waiting","reason":"capacity"}');
  await admission.read();
  expect(waveAdvances).toBe(0);
  await Bun.write(
    turnFile,
    '{"status":"waiting","reason":"capacity"}\n{"status":"admitted","waitMs":87}\n{"status":"finished","durationMs":3}\n',
  );
  await admission.read();
  await admission.read();
  log.commandFinished(queued, 0, admission.durationMs);
  log.stageFinished('prepare', 100);
  await log.flush();
  expect(waveAdvances).toBe(1);
  expect(log.stageCommandWork('prepare')).toEqual({
    count: 2,
    totalDurationMs: 15,
    totalWaitMs: 87,
  });
  const { events } = await readLauncherProgress(logFile, 0);
  expect(
    events
      .filter((event) => 'commandId' in event && event.commandId === queued)
      .map((event) => event.type),
  ).toEqual(['build-admission', 'build-admission', 'command-start', 'command-finish']);
  expect(
    events
      .filter((event) => 'commandId' in event && event.commandId === other)
      .map((event) => event.type),
  ).toEqual(['command-start', 'command-finish']);
});

test('a changing guard queue drains complete records across bounded reads', async () => {
  const root = await tempRoot('devkit-stage-accounting-');
  const turnFile = path.join(root, 'guard.turn');
  const reasons: BuildWaitReason[] = Array.from({ length: 256 }, (_, index) =>
    index % 2 === 0 ? 'capacity' : 'serving-headroom',
  );
  const notices: BuildAdmissionNotice[] = [];
  let turns = 0;
  const admission = new BuildAdmissionProgress(turnFile, () => {
    turns += 1;
  });
  admission.observe((notice) => notices.push(notice));
  const waiting = reasons.map<BuildAdmissionNotice>((reason) => ({
    status: 'waiting',
    reason,
  }));
  const pending = waiting.map((notice) => JSON.stringify(notice)).join('\n');
  const admitted: BuildAdmissionNotice = { status: 'admitted', waitMs: 12_000 };
  await Bun.write(turnFile, `${pending}\n${JSON.stringify(admitted)}`);
  await Promise.all([admission.read(), admission.read()]);
  expect(notices).toEqual(waiting);
  expect(turns).toBe(1);
  expect(admission.admitted).toBeFalse();
  await appendFile(turnFile, '\n{"status":"finished","durationMs":9}\n');
  await admission.read();
  expect(notices).toEqual([...waiting, admitted]);
  expect(admission.durationMs).toBe(9);
  await appendFile(turnFile, 'x'.repeat(4097));
  await expect(admission.read()).rejects.toThrow('build-admission-turn-record-too-large');
});

test('a build interrupted before the guard measured completion carries no invented duration', async () => {
  const root = await tempRoot('devkit-stage-accounting-');
  const logFile = path.join(root, 'attempt.log.jsonl');
  const log = new StageLog(logFile, []);
  log.stageStarted('prepare', 'Prepare', 1);
  const commandId = log.commandStarted('bun run build', true);
  log.buildAdmission({
    commandId,
    className: 'build',
    notice: { status: 'admitted', waitMs: 120 },
  });
  log.commandFinished(commandId, null);
  await log.flush();

  expect(log.stageCommandWork('prepare')).toEqual({
    count: 1,
    totalDurationMs: 0,
    totalWaitMs: 120,
    unmeasuredCount: 1,
  });
  expect(log.slowestCommands()).toEqual([]);
  const { events } = await readLauncherProgress(logFile, 0);
  const finished = events.find((event) => event.type === 'command-finish');
  expect(finished).toMatchObject({ commandId, exitCode: null });
  expect(finished).not.toHaveProperty('durationMs');
});

test('the unaccounted part of a stage is the time no operation and no command ran', () => {
  const stage = { startedAtMs: 1_000, finishedAtMs: 11_000 };
  const accounted = accountStage({
    stage,
    operations: [
      { id: 'install', startedAtMs: 1_000, finishedAtMs: 3_000 },
      { id: 'gates', startedAtMs: 3_500, finishedAtMs: 8_000 },
      { id: 'gates/cache', startedAtMs: 3_500, finishedAtMs: 4_000 },
      { id: 'install', startedAtMs: 10_000, finishedAtMs: 10_500 },
    ],
    commands: [
      /* Two commands of one slot inside `gates`: the second waits for the first. */
      { startedAtMs: 4_000, finishedAtMs: 6_000, waitMs: 0 },
      { startedAtMs: 4_000, finishedAtMs: 8_000, waitMs: 2_000 },
      /* A command no operation names. */
      { startedAtMs: 8_000, finishedAtMs: 9_000, waitMs: 0 },
      /* A command of an earlier run of the same stage name. */
      { startedAtMs: 100, finishedAtMs: 900, waitMs: 700 },
    ],
  });
  expect(accounted.operations).toEqual([
    { id: 'install', durationMs: 2_500 },
    { id: 'gates', durationMs: 4_500 },
    { id: 'gates/cache', durationMs: 500 },
  ]);
  expect(accounted.commandWaitMs).toBe(2_000);
  /* 3.0–3.5 s, 9.0–10.0 s and 10.5–11.0 s. */
  expect(accounted.unaccountedMs).toBe(2_000);
});

test('an operation named inside another is kept under its path, and nothing is kept outside a stage', async () => {
  const spans: StageOperationSpan[] = [];
  expect(await measureStageOperation('outside', async () => 1)).toBe(1);
  await collectStageOperations(spans, () =>
    measureStageOperation('supervisor-activation', () =>
      measureStageOperation('prior-state', async () => {}),
    ),
  );
  expect(spans.map((span) => span.id)).toEqual([
    'supervisor-activation/prior-state',
    'supervisor-activation',
  ]);
});

test('the result says work and queue apart, and which stage time has no name', () => {
  const sha = 'a'.repeat(40);
  const at = '2026-11-10T10:00:00.000Z';
  const result = ReleaseCommandResultSchema.parse({
    ...failedReleaseResult({
      command: 'deploy',
      sha,
      transport: 'direct',
      startedAt: new Date(at),
      error: new Error('fixture'),
    }),
    status: 'succeeded',
    failure: null,
    stages: [
      {
        id: 'prepare',
        startedAt: at,
        finishedAt: at,
        durationMs: 297_000,
        operations: [
          { id: 'gate-execution', durationMs: 184_000 },
          { id: 'gate-cache-restore', durationMs: 3 },
        ],
        commandWaitMs: 349_000,
        unaccountedMs: 400,
      },
      {
        id: 'preflight',
        startedAt: at,
        finishedAt: at,
        durationMs: 19_000,
        operations: [{ id: 'runtime-current', durationMs: 17_500 }],
        unaccountedMs: 1_200,
      },
      { id: 'verify', startedAt: at, finishedAt: at, durationMs: 12 },
    ],
    slowestCommands: [
      {
        stage: 'prepare',
        command: 'bun test packages/backend',
        startedAt: at,
        finishedAt: at,
        durationMs: 165_000,
        exitCode: 0,
      },
      {
        stage: 'prepare',
        command: 'bun run check:tools',
        startedAt: at,
        finishedAt: at,
        durationMs: 11_000,
        waitMs: 173_000,
        exitCode: 0,
      },
    ],
  });
  const text = formatReleaseResult(result);
  expect(text).toContain(
    'slowest     bun test packages/backend=165.0s · bun run check:tools=11.0s (+173.0s queued)',
  );
  expect(text).toContain('prepare-time queued=349.0s · gate-execution=184.0s');
  expect(text).toContain('preflight-time runtime-current=17.5s · unnamed=1.2s');
  expect(text).not.toContain('verify-time');
  expect(text).not.toContain('gate-cache-restore');
});
