import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { LauncherObservation } from '../src/artifact/launcher-evidence.ts';
import {
  LAUNCHER_PROGRESS_MAX_EVENTS,
  LAUNCHER_PROGRESS_TEXT_MAX,
  type LauncherProgress,
  type LauncherProgressEvent,
  readLauncherProgress,
} from '../src/artifact/launcher-progress.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import { LocalStageProgress } from '../src/progress/local-stage-progress.ts';
import { ReleaseProgressEventSchema } from '../src/progress/progress-contract.ts';
import { ReleaseProgress, withReleaseProgress } from '../src/progress/progress-stream.ts';
import { attemptLogFileName } from '../src/release/log-artifact-contract.ts';
import { observeDirectReleaseInvocation } from '../src/transports/launcher-observation.ts';
import { LauncherProgressReport } from '../src/transports/launcher-progress-report.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const sha = 'a'.repeat(40);
const at = '2026-10-27T08:00:00.000Z';

function entry(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ timestamp: at, stage: 'prepare', hidden: false, stream: 'engine', fragment: false, ...fields })}\n`;
}

async function log(lines: string[]): Promise<string> {
  const file = path.join(await tempRoot('launcher-progress-'), 'attempt.log.jsonl');
  await writeFile(file, lines.join(''));
  return file;
}

describe('the node hands over stage log events after a cursor', () => {
  test('structural events travel, command output stays, and a reread brings nothing', async () => {
    const commandId = randomUUID();
    const file = await log([
      entry({ type: 'stage-start', text: 'Prepare candidate' }),
      entry({ type: 'command-start', text: 'bun run build', commandId }),
      entry({
        type: 'output',
        text: 'private build output',
        hidden: true,
        commandId,
        stream: 'stdout',
      }),
      entry({
        type: 'command-finish',
        text: 'bun run build',
        hidden: true,
        commandId,
        durationMs: 4200,
        exitCode: 0,
      }),
      entry({ type: 'evidence', text: 'admission margin 2 GiB' }),
      entry({ type: 'stage-finish', text: '5.0s' }),
    ]);
    const first = await readLauncherProgress(file, 0);
    expect(first.events.map((event) => event.type)).toEqual([
      'stage-start',
      'command-start',
      'command-finish',
      'stage-finish',
    ]);
    expect(first.events[2]).toEqual({
      at,
      type: 'command-finish',
      stage: 'prepare',
      text: 'bun run build',
      commandId,
      durationMs: 4200,
      exitCode: 0,
    });
    expect(JSON.stringify(first)).not.toContain('private build output');
    expect(first.more).toBe(false);
    expect(first.cursor).toBe(Buffer.byteLength(await Bun.file(file).text()));
    expect(await readLauncherProgress(file, first.cursor)).toEqual({
      cursor: first.cursor,
      events: [],
      more: false,
      skippedLines: 0,
    });
  });

  test('a line still being written waits for its end', async () => {
    const whole = entry({ type: 'stage-start', text: 'Migrate database' });
    const file = await log([whole.slice(0, 20)]);
    expect(await readLauncherProgress(file, 0)).toMatchObject({ cursor: 0, events: [] });
    await appendFile(file, whole.slice(20));
    const read = await readLauncherProgress(file, 0);
    expect(read.events.map((event) => event.text)).toEqual(['Migrate database']);
    expect(read.cursor).toBe(Buffer.byteLength(whole));
  });

  test('one reply is bounded in events and text, and the rest follows', async () => {
    const count = LAUNCHER_PROGRESS_MAX_EVENTS + 6;
    const long = 'x'.repeat(LAUNCHER_PROGRESS_TEXT_MAX * 3);
    const file = await log(
      Array.from({ length: count }, (_, index) =>
        entry({
          type: 'command-start',
          text: `${index} ${long}`,
          commandId: randomUUID(),
        }),
      ),
    );
    const first = await readLauncherProgress(file, 0);
    expect(first.events).toHaveLength(LAUNCHER_PROGRESS_MAX_EVENTS);
    expect(first.more).toBe(true);
    expect(first.events[0]?.text).toHaveLength(LAUNCHER_PROGRESS_TEXT_MAX);
    expect(first.events[0]?.text.endsWith('…')).toBe(true);
    const rest = await readLauncherProgress(file, first.cursor);
    expect(rest.events.map((event) => Number(event.text.split(' ')[0]))).toEqual(
      Array.from({ length: 6 }, (_, index) => LAUNCHER_PROGRESS_MAX_EVENTS + index),
    );
    expect(rest.more).toBe(false);
  });

  test('an absent log is no progress, and a foreign line is counted, not shown', async () => {
    const missing = path.join(await tempRoot('launcher-progress-'), 'absent.log.jsonl');
    expect(await readLauncherProgress(missing, 0)).toEqual({
      cursor: 0,
      events: [],
      more: false,
      skippedLines: 0,
    });
    const file = await log([
      'not json\n',
      entry({ type: 'failure', text: 'gate failed' }),
    ]);
    expect(await readLauncherProgress(file, 0)).toMatchObject({
      events: [{ type: 'failure', text: 'gate failed' }],
      skippedLines: 1,
    });
  });
});

function observation(
  state: 'running' | 'verified' | 'failed',
  stage: string,
  progress: LauncherProgress | null,
): LauncherObservation {
  const terminal = state !== 'running';
  return {
    schema: 'release-launcher-observation/v1',
    launcher: {
      schema: 'release-launcher-evidence/v1',
      invocationId,
      sha,
      state: terminal ? 'terminal' : 'launcher-starting',
      acceptedAt: at,
      updatedAt: at,
      pid: 1,
      processIdentity: 'fixture',
      exitCode: terminal ? (state === 'verified' ? 0 : 1) : null,
      phase: terminal ? 'finalization' : 'engine',
      diagnosticRef: `lla1_${randomUUID()}`,
      stderrBytes: 0,
      stderrComplete: true,
      stderrSha256: null,
    },
    alive: true,
    engine: { state, stage },
    progress,
  };
}

type NonAdmissionEvent = Exclude<LauncherProgressEvent, { type: 'build-admission' }>;

function event(
  type: NonAdmissionEvent['type'],
  stage: string,
  text: string,
  extra: Partial<NonAdmissionEvent> = {},
): LauncherProgressEvent {
  return { at, type, stage, text, ...extra };
}

const invocationId = randomUUID();

test('local and direct release progress relay the same slot evidence with one terminal rendering', async () => {
  const root = await tempRoot('release-admission-progress-');
  const attemptId = randomUUID();
  const logFile = attemptLogFileName(sha, attemptId);
  const logPath = path.join(root, 'state/runtime/attempts', logFile);
  const stageLog = new StageLog(logPath, ['private-value']);
  stageLog.stageStarted('prepare', 'Prepare', 1);
  const commandId = stageLog.commandStarted('bun run build private-value', true);
  const context = { commandId, className: 'build' };
  stageLog.buildAdmission({
    ...context,
    notice: { status: 'waiting', reason: 'capacity' },
  });
  stageLog.buildAdmission({ ...context, notice: { status: 'admitted', waitMs: 1240 } });
  stageLog.commandFinished(commandId, 0, 30);
  await stageLog.flush();
  const pointerFile = path.join(
    root,
    'state/runtime/invocations',
    `${invocationId}.json`,
  );
  const pointer = {
    schemaVersion: 1,
    invocationId,
    attemptId,
    sha,
    attemptFile: `${sha}-${attemptId}.json`,
    logFile,
    startedAt: at,
    updatedAt: at,
  };
  await Bun.write(pointerFile, JSON.stringify(pointer));

  const directLines: string[] = [];
  const localLines: string[] = [];
  const direct = new ReleaseProgress(path.join(root, 'direct.ndjson'), invocationId);
  const local = new ReleaseProgress(path.join(root, 'local.ndjson'), invocationId, {
    write: (line) => localLines.push(line),
  });
  try {
    const reader = new LauncherProgressReport((line) => directLines.push(line));
    const window = await readLauncherProgress(logPath, 0);
    withReleaseProgress(direct, () =>
      reader.take(observation('running', 'prepare', window)),
    );
    await new LocalStageProgress(local, root, invocationId, sha).finish();
    const [remote, onHost] = await Promise.all(
      [direct.file, local.file].map(async (file) => {
        const raw = await Bun.file(file).text();
        expect(raw).not.toContain('private-value');
        return raw
          .trim()
          .split('\n')
          .map((line) => ReleaseProgressEventSchema.parse(JSON.parse(line)))
          .map(({ at: _time, ...event }) => event);
      }),
    );
    expect(remote).toEqual(onHost);
    expect(remote?.map((event) => event.kind)).toEqual([
      'stage.started',
      'build.admission',
      'build.admission',
      'command.started',
      'command.finished',
    ]);
    expect(
      directLines.filter((line) => line.includes('waiting for a build slot')),
    ).toHaveLength(1);
    expect(directLines.filter((line) => line.includes('build admitted'))).toHaveLength(1);
    expect(localLines).toEqual([]);

    const wrongSha = new ReleaseProgress(
      path.join(root, 'wrong-sha.ndjson'),
      invocationId,
    );
    const wrongInvocation = new ReleaseProgress(
      path.join(root, 'wrong-id.ndjson'),
      invocationId,
    );
    try {
      await new LocalStageProgress(wrongSha, root, invocationId, '0'.repeat(40)).finish();
      await Bun.write(
        pointerFile,
        JSON.stringify({ ...pointer, invocationId: randomUUID() }),
      );
      await new LocalStageProgress(wrongInvocation, root, invocationId, sha).finish();
      expect(await Bun.file(wrongSha.file).exists()).toBeFalse();
      expect(await Bun.file(wrongInvocation.file).exists()).toBeFalse();
    } finally {
      wrongSha.dispose();
      wrongInvocation.dispose();
    }
  } finally {
    direct.dispose();
    local.dispose();
  }
});

const config = defineReleaseDeployConfig({
  project: {
    ...portableProject,
    runtimeRoot: '/srv/fixture-runtime',
    lockWaitSeconds: 1,
  },
  projectRoot: '/srv/fixture-runtime',
  artifactRoot: '/srv/fixture-artifact',
  runnerEntrypoint: '/srv/fixture-runtime/runner.ts',
});

async function watch(replies: LauncherObservation[]) {
  const lines: string[] = [];
  const cursors: number[] = [];
  const sleeps: number[] = [];
  let clock = 0;
  const outcome = observeDirectReleaseInvocation({
    config,
    invocationId,
    sha,
    pollIntervalMs: 1000,
    observationTimeoutMs: 60_000,
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps.push(cursors.length);
      clock += milliseconds;
    },
    read: async (_timeout, cursor) => {
      cursors.push(cursor);
      const reply = replies[Math.min(cursors.length - 1, replies.length - 1)];
      if (!reply) throw new Error('fixture replies exhausted');
      return reply;
    },
    report: (line) => lines.push(line),
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return { ...(await outcome), lines, cursors, sleeps };
}

describe('the operator sees each stage and command once', () => {
  test('a sequence of evidence becomes one line per event, and unchanged evidence prints nothing', async () => {
    const started = observation('running', 'prepare', {
      cursor: 100,
      events: [
        event('stage-start', 'prepare', 'Prepare candidate'),
        event('command-start', 'prepare', 'bun run build'),
      ],
      more: false,
      skippedLines: 0,
    });
    const unchanged = observation('running', 'prepare', {
      cursor: 100,
      events: [],
      more: false,
      skippedLines: 0,
    });
    const finished = observation('verified', 'verify', {
      cursor: 250,
      events: [
        event('command-finish', 'prepare', 'bun run build', {
          durationMs: 61_250,
          exitCode: 0,
        }),
        event('stage-finish', 'prepare', '62.0s'),
        event('stage-start', 'migrate', 'Migrate database'),
        event('stage-finish', 'migrate', '1.2s'),
        event('stage-start', 'verify', 'Verify production'),
        event('command-start', 'verify', 'curl /health'),
        event('command-finish', 'verify', 'curl /health', {
          durationMs: 80,
          exitCode: 0,
        }),
        event('stage-finish', 'verify', '0.3s'),
      ],
      more: false,
      skippedLines: 0,
    });
    const run = await watch([started, unchanged, unchanged, finished]);
    expect(run).toMatchObject({ value: finished });
    expect(run.cursors).toEqual([0, 100, 100, 100]);
    expect(run.lines).toEqual([
      '→ stage prepare: Prepare candidate',
      '  prepare $ bun run build',
      '  prepare exit 0 in 61.3s: bun run build',
      '✓ stage prepare finished in 62.0s',
      '→ stage migrate: Migrate database',
      '✓ stage migrate finished in 1.2s',
      '→ stage verify: Verify production',
      '  verify $ curl /health',
      '  verify exit 0 in 0.1s: curl /health',
      '✓ stage verify finished in 0.3s',
      '✓ production verified at stage verify; last command exit 0: curl /health',
    ]);
  });

  test('a refusal names the stage it failed at and its last command, not the cleanup after it', async () => {
    const failed = observation('failed', 'migrate', {
      cursor: 90,
      events: [
        event('stage-start', 'migrate', 'Migrate database'),
        event('command-start', 'migrate', 'bun x prisma migrate deploy'),
        event('command-finish', 'migrate', 'bun x prisma migrate deploy', {
          durationMs: 2000,
          exitCode: 1,
        }),
        event('failure', 'migrate', 'migration 20261027 failed'),
        event('stage-start', 'cleanup', 'Clean up'),
        event('command-start', 'cleanup', 'rm -rf staging'),
        event('command-finish', 'cleanup', 'rm -rf staging', { exitCode: 0 }),
        event('stage-finish', 'cleanup', '0.1s'),
      ],
      more: false,
      skippedLines: 0,
    });
    const run = await watch([failed]);
    expect('error' in run ? String(run.error) : 'verified').toContain('engine-failed');
    expect(run.lines).toContain('✗ migrate: migration 20261027 failed');
    expect(run.lines.slice(-2)).toEqual([
      '✓ stage cleanup finished in 0.1s',
      '✗ release engine-failed at stage migrate; last command exit 1: bun x prisma migrate deploy',
    ]);
  });

  test('the verdict waits until the node has handed over every event before it', async () => {
    const first = observation('verified', 'verify', {
      cursor: 10,
      events: [event('stage-start', 'prepare', 'Prepare candidate')],
      more: true,
      skippedLines: 0,
    });
    const rest = observation('verified', 'verify', {
      cursor: 20,
      events: [event('stage-start', 'verify', 'Verify production')],
      more: false,
      skippedLines: 0,
    });
    const run = await watch([first, rest]);
    expect(run).toMatchObject({ value: rest });
    expect(run.cursors).toEqual([0, 10]);
    expect(run.sleeps).toEqual([]);
    expect(run.lines).toEqual([
      '→ stage prepare: Prepare candidate',
      '→ stage verify: Verify production',
      '✓ production verified at stage verify; no command ran',
    ]);
  });

  test('an observer without progress still ends with the engine stage', async () => {
    const run = await watch([
      { ...observation('verified', 'verify', null), progress: undefined },
    ]);
    expect(run.lines).toEqual(['✓ production verified at stage verify; no command ran']);
  });
});
