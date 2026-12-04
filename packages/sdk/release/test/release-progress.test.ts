import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import {
  finishReleaseProgress,
  finishReleaseProgressFromAttempt,
} from '../src/progress/attempt-finished.ts';
import {
  type ReleaseProgressEvent,
  ReleaseProgressEventSchema,
} from '../src/progress/progress-contract.ts';
import {
  defaultReleaseProgressFile,
  pruneReleaseProgress,
} from '../src/progress/progress-location.ts';
import { renderReleaseProgress } from '../src/progress/progress-render.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import { runDeployCli } from '../src/runner/deploy.ts';
import { executeDeployTransport } from '../src/transports/transports.ts';
import {
  createLoopbackDeployFixture,
  loopbackReleasePlan,
} from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

/** Every line of a stream, each one held to the published schema. */
async function streamOf(file: string): Promise<ReleaseProgressEvent[]> {
  const text = await readFile(file, 'utf8');
  expect(text.endsWith('\n')).toBe(true);
  return text
    .trimEnd()
    .split('\n')
    .map((line) => ReleaseProgressEventSchema.parse(JSON.parse(line)));
}

function terminalOf(events: ReleaseProgressEvent[]) {
  const finished = events.filter((event) => event.kind === 'attempt.finished');
  expect(finished).toHaveLength(1);
  expect(events.at(-1)?.kind).toBe('attempt.finished');
  const [terminal] = finished;
  if (terminal?.kind !== 'attempt.finished') throw new Error('no terminal event');
  return terminal;
}

function silenced<T>(action: () => Promise<T>): Promise<T> {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const error = spyOn(console, 'error').mockImplementation(() => {});
  return action().finally(() => {
    log.mockRestore();
    error.mockRestore();
  });
}

describe('release progress stream', () => {
  test('numbers its events without gaps, beats while silent and ends once', async () => {
    const root = await tempRoot('stitchdevkit-release-progress-');
    const file = path.join(root, 'attempt.ndjson');
    const progress = new ReleaseProgress(file, '0b3f1c8e-6d2a-4f57-9a61-3c1d2e4f5a6b', {
      write: () => {},
      heartbeatMs: 20,
    });
    progress.emit({
      kind: 'attempt.started',
      command: 'deploy',
      transport: 'local',
      eventsFile: file,
    });
    const beating = await untilRead(
      () => streamOf(file),
      (events) => events.filter((event) => event.kind === 'heartbeat').length >= 2,
    );
    const heartbeat = beating.find((event) => event.kind === 'heartbeat');
    expect(heartbeat).toMatchObject({ phase: 'plan', stage: null });
    expect(
      heartbeat?.kind === 'heartbeat' ? heartbeat.sinceLastEventMs : -1,
    ).toBeGreaterThanOrEqual(0);
    progress.record({
      kind: 'attempt.finished',
      outcome: 'no-op',
      sha: null,
      productionTouched: false,
      stoppedAt: null,
      release: null,
      failure: null,
      downtimeMs: null,
      durationMs: 1,
      nextAction: 'none',
      closedBy: 'operator',
    });
    expect(() =>
      progress.record({ kind: 'failure', stage: null, message: 'late' }),
    ).toThrow('release-progress-already-finished');
    const events = await streamOf(file);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    terminalOf(events);
    /* No heartbeat follows the terminal event. */
    const settled = await untilRead(
      () => streamOf(file),
      (now) => now.length === events.length,
      200,
    );
    expect(settled.at(-1)?.kind).toBe('attempt.finished');
  });

  test('renders the operator lines the release has always printed', () => {
    expect(
      renderReleaseProgress({ kind: 'wave.started', wave: 2, of: 4, gates: ['a', 'b'] }),
    ).toBe('→ release gate wave 2/4: 2');
    expect(
      renderReleaseProgress({
        kind: 'release.named',
        tag: 'v1.2.3',
        version: '1.2.3',
        naming: 'bumped',
      }),
    ).toBe('→ release named v1.2.3, committed and tagged');
    expect(
      renderReleaseProgress({
        kind: 'release.named',
        tag: 'v2026.12.03.2',
        version: '2026.12.03.2',
        naming: 'bumped',
        carriedNotesFrom: '2026.12.03.1',
      }),
    ).toBe(
      '→ release named v2026.12.03.2, committed and tagged (carried notes from 2026.12.03.1)',
    );
    expect(
      ReleaseProgressEventSchema.safeParse({
        schema: 'release-progress/v1',
        seq: 1,
        at: '2026-12-03T12:00:00.000Z',
        invocationId: '0b3f1c8e-6d2a-4f57-9a61-3c1d2e4f5a6b',
        phase: 'plan',
        kind: 'release.named',
        tag: 'v2026.12.03.2',
        version: '2026.12.03.2',
        naming: 'bumped',
        carriedNotesFrom: '2026.12.03.1',
      }).success,
    ).toBe(true);
    expect(
      ReleaseProgressEventSchema.safeParse({
        schema: 'release-progress/v1',
        seq: 1,
        at: '2026-12-03T12:00:00.000Z',
        invocationId: '0b3f1c8e-6d2a-4f57-9a61-3c1d2e4f5a6b',
        phase: 'plan',
        kind: 'release.named',
        tag: 'v2026.12.03.2',
        version: '2026.12.03.2',
        naming: 'bumped',
        carriedNotesFrom: '',
      }).success,
    ).toBe(false);
    expect(
      renderReleaseProgress({
        kind: 'release.named',
        tag: 'v1.2.3',
        version: '1.2.3',
        naming: 'current',
      }),
    ).toBeNull();
    expect(
      renderReleaseProgress({ kind: 'stage.started', stage: 'prepare', title: 'gates' }),
    ).toBe('→ stage prepare: gates');
    expect(
      renderReleaseProgress({
        kind: 'command.finished',
        stage: 'build',
        command: 'bun run build',
        exitCode: 0,
        durationMs: 1500,
      }),
    ).toBe('  build exit 0 in 1.5s: bun run build');
    expect(
      renderReleaseProgress({ kind: 'failure', stage: null, message: 'refused' }),
    ).toBe('✗ release: refused');
    expect(
      renderReleaseProgress({
        kind: 'heartbeat',
        stage: null,
        elapsedMs: 1,
        sinceLastEventMs: 1,
      }),
    ).toBeNull();
  });

  test('a released local deploy streams its stages and ends released', async () => {
    const host = await createLoopbackDeployFixture({ supervisedProcesses: true });
    const invocationId = '5e0d7c2a-1b3f-4a8e-9c6d-2f4b1a3e5c7d';
    const released = await silenced(() =>
      runDeployCli(host.config, ['--local', '--json', '--invocation-id', invocationId]),
    );
    expect(released).toMatchObject({ status: 'succeeded' });
    const file = await defaultReleaseProgressFile(host.projectRoot, invocationId);
    expect(file.startsWith(path.join(host.projectRoot, '.git'))).toBe(true);
    const events = await streamOf(file);
    expect(events[0]).toMatchObject({
      kind: 'attempt.started',
      invocationId,
      transport: 'local',
    });
    expect(events.every((event) => event.invocationId === invocationId)).toBe(true);
    const stages = events.flatMap((event) =>
      event.kind === 'stage.started' ? [event.stage] : [],
    );
    expect(stages).toContain('prepare');
    expect(stages).toContain('activate');
    expect(
      events
        .filter((event) => event.kind === 'stage.started')
        .every((e) => e.phase === 'node'),
    ).toBe(true);
    expect(terminalOf(events)).toMatchObject({
      outcome: 'released',
      productionTouched: true,
      sha: host.sha,
      failure: null,
      nextAction: 'none',
      closedBy: 'operator',
    });
    /* The stream lives outside the tree: the release left the checkout clean. */
    expect(requireProcessSync(['git', 'status', '--porcelain'], host.projectRoot)).toBe(
      '',
    );
  }, 300_000);

  test('a repository keeps its newest streams and their gate output', async () => {
    const root = await tempRoot('stitchdevkit-release-progress-');
    for (const [index, name] of ['old', 'middle', 'new'].entries()) {
      const file = path.join(root, `${name}.ndjson`);
      await writeFile(file, '');
      await mkdir(path.join(root, `${name}.gates`));
      await utimes(file, 1_000 + index, 1_000 + index);
    }
    await pruneReleaseProgress(root, 2);
    expect((await readdir(root)).sort()).toEqual([
      'middle.gates',
      'middle.ndjson',
      'new.gates',
      'new.ndjson',
    ]);
  });

  test('a source gate that fails stops the release before production and points at its output', async () => {
    const host = await createLoopbackDeployFixture({ failGate: true, sourceGate: true });
    const root = await tempRoot('stitchdevkit-release-progress-');
    const invocationId = '7a1c3e5f-2b4d-4c6e-8f0a-1b3c5d7e9f2a';
    const progress = new ReleaseProgress(path.join(root, 'stream.ndjson'), invocationId, {
      write: () => {},
    });
    const startedAt = new Date();
    const error = await silenced(() =>
      withReleaseProgress(progress, () =>
        executeDeployTransport({
          config: host.config,
          invocationId,
          sha: host.sha,
          activeSha: null,
          plan: loopbackReleasePlan,
          mode: 'direct',
          startedAt,
          orchestration: [],
          executables: host.executables,
        }),
      ).then(
        () => null,
        (cause: unknown) => cause,
      ),
    );
    expect(error).not.toBeNull();
    finishReleaseProgress(
      progress,
      failedReleaseResult({
        command: 'deploy',
        sha: host.sha,
        transport: 'direct',
        startedAt,
        error,
        invocationId,
      }),
    );
    const events = await streamOf(progress.file);
    const gate = events.find((event) => event.kind === 'gate.finished');
    expect(gate).toMatchObject({
      phase: 'local',
      gate: 'service-gate',
      outcome: 'failed',
      failure: { code: 'gate-failed' },
    });
    if (gate?.kind !== 'gate.finished' || !gate.failure?.output)
      throw new Error('the failed gate names no output');
    const output = await readFile(gate.failure.output.file);
    expect(
      output.subarray(gate.failure.output.from, gate.failure.output.to).toString(),
    ).toContain('fixture gate failed');
    expect(events.find((event) => event.kind === 'wave.finished')).toMatchObject({
      outcome: 'failed',
    });
    expect(terminalOf(events)).toMatchObject({
      outcome: 'refused-before-production',
      productionTouched: false,
      stoppedAt: { phase: 'local', gate: 'service-gate' },
      failure: { code: 'gate-failed' },
      nextAction: 'fix-and-retry',
    });
  }, 300_000);

  test('a node that refuses before mutation says so, with the refusal named by its code', async () => {
    const host = await createLoopbackDeployFixture({ failGate: true });
    const root = await tempRoot('stitchdevkit-release-progress-');
    const invocationId = '3c5e7a9b-1d2f-4e6a-8b0c-2d4f6a8c0e1b';
    const progress = new ReleaseProgress(path.join(root, 'stream.ndjson'), invocationId, {
      write: () => {},
    });
    const startedAt = new Date();
    const error = await silenced(() =>
      withReleaseProgress(progress, () =>
        executeDeployTransport({
          config: host.config,
          invocationId,
          sha: host.sha,
          activeSha: null,
          plan: loopbackReleasePlan,
          mode: 'direct',
          startedAt,
          orchestration: [],
          executables: host.executables,
        }),
      ).then(
        () => null,
        (cause: unknown) => cause,
      ),
    );
    const failure = failedReleaseResult({
      command: 'deploy',
      sha: host.sha,
      transport: 'direct',
      startedAt,
      error,
      invocationId,
    });
    expect(failure.failure?.engineDetail).toBeDefined();
    /* The refusal the engine words with a code, as a maintenance window's inspection does. */
    const refused = {
      ...failure,
      failure: {
        kind: failure.failure?.kind ?? 'command',
        stage: failure.failure?.stage ?? null,
        detail: failure.failure?.detail ?? 'engine-failed',
        engineDetail: 'pm2-predecessor-resources-epoch-changed: 4242',
      },
    };
    finishReleaseProgress(progress, refused);
    const events = await streamOf(progress.file);
    expect(
      events.some((event) => event.kind === 'stage.started' && event.stage === 'prepare'),
    ).toBe(true);
    expect(terminalOf(events)).toMatchObject({
      outcome: 'refused-before-mutation',
      productionTouched: false,
      stoppedAt: { phase: 'node', stage: 'prepare', gate: null },
      failure: { code: 'pm2-predecessor-resources-epoch-changed' },
      nextAction: 'fix-and-retry',
    });
  }, 300_000);

  test('a stream its operator left open is closed from the attempt the node kept', async () => {
    const root = await tempRoot('stitchdevkit-release-progress-');
    const file = path.join(root, 'stream.ndjson');
    const invocationId = '9d1f3b5c-7e2a-4c6b-8d0e-3f5a7b9c1d2e';
    const operator = new ReleaseProgress(file, invocationId, { write: () => {} });
    operator.emit({
      kind: 'release.named',
      tag: 'v9.0.0',
      version: '9.0.0',
      naming: 'bumped',
    });
    operator.enter('node');
    operator.record({ kind: 'stage.started', stage: 'activate', title: 'activate' });
    operator.dispose();

    const resumed = ReleaseProgress.resume(file, invocationId);
    if (!resumed) throw new Error('the stream was not found');
    expect(resumed.closed).toBe(false);
    const sha = 'a'.repeat(40);
    finishReleaseProgressFromAttempt(
      resumed,
      ReleaseAttemptSchema.parse({
        schemaVersion: 2,
        attemptId: '1f3a5c7e-9b2d-4f6a-8c0e-2b4d6f8a0c1e',
        invocationId,
        observation: {
          schemaVersion: 1,
          projectId: 'progress',
          deploymentId: 'primary',
          environment: 'production',
        },
        command: 'deploy',
        sha,
        previousSha: null,
        currentSha: null,
        status: 'failed',
        stage: 'activate',
        startedAt: '2026-10-29T05:00:00.000Z',
        finishedAt: '2026-10-29T05:01:00.000Z',
        transitionAt: '2026-10-29T05:01:00.000Z',
        transitionOrdinal: 3,
        failureCount: 1,
        failureKind: 'Error',
        failureDetail: 'activation-refused: candidate unhealthy',
        recovery: 'rolled-back',
        candidateDigest: null,
        candidateReused: false,
        database: {
          mode: 'skipped-no-impact',
          stageEntered: false,
          pendingDetected: false,
          pendingFingerprint: null,
          migrationsApplied: false,
          seedExecuted: false,
          mutationPossible: false,
        },
        plan: null,
        gateEvidence: null,
        processActivation: null,
        stages: [],
        cleanup: null,
        freshVerification: null,
        releaseContent: { status: 'unavailable', reason: 'source-not-captured' },
        slowestCommands: [],
        gateCaches: [],
        buildCaches: [],
      }),
    );
    resumed.dispose();
    const events = await streamOf(file);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(terminalOf(events)).toMatchObject({
      outcome: 'restored',
      productionTouched: true,
      release: { tag: 'v9.0.0', naming: 'bumped' },
      failure: { code: 'activation-refused' },
      durationMs: 60_000,
      closedBy: 'terminal-result',
    });
    expect(
      ReleaseProgress.resume(path.join(root, 'absent.ndjson'), invocationId),
    ).toBeNull();
    expect(ReleaseProgress.resume(file, invocationId)?.closed).toBe(true);
  });
});
