import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import { runUnprivileged } from '../../../../test/fixtures/as-unprivileged.ts';
import {
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  computeRunPlanDigest,
  RUN_PROGRESS_HISTORY_SCHEMA,
  RUN_PROGRESS_SCHEMA,
} from '../../src/run-progress-contract.ts';
import {
  writeRunProgressFile,
  writeRunProgressHistory,
} from '../../src/run-progress-store.ts';
import { hostAppsDoctor } from '../src/apps/command-contract.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { HostAppsSnapshotSchema } from '../src/host-apps/contract.ts';
import { runNodeMulticall } from '../src/node/commands/multicall-cli.ts';
import {
  appendPauseHistory,
  readPauseHistory,
} from '../src/node/memory/pause-history.ts';
import {
  PAUSE_CONTEXT_DIRECTORY,
  type ReleaseMemoryPause,
  readPauseContext,
  writePause,
  writePauseContext,
} from '../src/node/memory/pause-records.ts';
import {
  type Pm2Control,
  pauseStandsForRun,
  RELEASE_MEMORY_PAUSES,
  recoverReleaseMemoryPause,
} from '../src/node/memory/stand-pause.ts';
import { runNodeStandPausesRead } from '../src/node/memory/stand-pauses-read-cli.ts';
import type { ReleaseMemory } from '../src/node/policy/release-memory-contract.ts';
import { admitRun } from '../src/run/admission.ts';
import {
  NodeMemoryPauseSnapshotSchema,
  readNodeMemoryPauses,
} from '../src/run/node-memory-pauses.ts';
import { restoreSealedFixtureDirectories } from './fixtures/sealed-fixture.ts';

const tempRoot = temporaryRoots({ beforeRemoval: restoreSealedFixtureDirectories });

const POLICY: ReleaseMemory = {
  schema: 'release-memory/v1',
  pausePm2: [
    { name: 'dev-frontend', reason: 'dev server holds 3 GiB' },
    { name: 'dev-backend', reason: 'dev API holds 1 GiB' },
  ],
};

function memoryPm2(initialOnline: readonly string[]): {
  pm2: Pm2Control;
  calls: string[];
  online: Set<string>;
} {
  const online = new Set(initialOnline);
  const held = ['dev-frontend', 'dev-backend'];
  const calls: string[] = [];
  return {
    calls,
    online,
    pm2: {
      online: async (names) => names.filter((name) => online.has(name)),
      fallen: async () => [],
      held: async () => held,
      stop: async (names) => {
        calls.push(`stop:${names.join(',')}`);
        for (const name of names) online.delete(name);
      },
      start: async (names) => {
        calls.push(`start:${names.join(',')}`);
        for (const name of names) online.add(name);
      },
    },
  };
}

async function createIsolatedManagedNode(options: { withReleaseMemory?: boolean } = {}) {
  const targetRoot = await tempRoot('devkit-stand-pauses-node-');
  const policyDirectory = path.join(targetRoot, 'etc/stitchdevkit');
  const stateRoot = path.join(targetRoot, 'var/lib/stitchdevkit/apps');
  const recordsDirectory = path.join(stateRoot, RELEASE_MEMORY_PAUSES);
  const progressRoot = path.join(stateRoot, 'run-progress');
  await mkdir(policyDirectory, { recursive: true });
  await mkdir(stateRoot, { recursive: true });

  const profileFile = path.join(policyDirectory, 'apps-profile.json');
  await writeFile(
    profileFile,
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'test',
      stateRoot,
    })}\n`,
  );
  await writeFile(
    path.join(policyDirectory, 'run-envelope.json'),
    `${JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        admissionRoot: stateRoot,
        concurrentRuns: 1,
        budget: { memoryMb: 4_096, cpuPercent: 200, scratchMb: 1_024 },
      },
    })}\n`,
  );
  if (options.withReleaseMemory !== false) {
    await writeFile(
      path.join(policyDirectory, 'release-memory.json'),
      `${JSON.stringify(POLICY)}\n`,
    );
  }
  return {
    targetRoot,
    policyDirectory,
    profileFile,
    stateRoot,
    recordsDirectory,
    progressRoot,
  };
}

describe('stand pause ETA resolution', () => {
  test('computes expectedReturnAt from live run-progress previousSuccess and clears it after return', async () => {
    const node = await createIsolatedManagedNode();
    const admissionId = '44444444-4444-4444-8444-444444444444';
    const fake = memoryPm2(['dev-frontend']);
    const session = await pauseStandsForRun({
      memory: POLICY,
      pm2: fake.pm2,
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
    const fake = memoryPm2(['dev-frontend']);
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
      pm2: fake.pm2,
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
      pm2: fake.pm2,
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
    const fake = memoryPm2(['dev-frontend', 'dev-backend']);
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
      pm2: fake.pm2,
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

    /* Operator manually starts dev-frontend; restore narrows pause.stands to ['dev-backend']. */
    fake.online.add('dev-frontend');
    await session.restore();
    const narrowedSnapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      progressRoot: node.progressRoot,
      now: () => now,
    });
    expect(narrowedSnapshot.status).toBe('ok');
    if (narrowedSnapshot.status === 'ok') {
      expect(narrowedSnapshot.pauses[0]?.stands).toEqual(['dev-backend']);
      expect(narrowedSnapshot.pauses[0]?.reasons).toEqual({
        'dev-backend': 'dev API holds 1 GiB',
      });
    }
  });
});

describe('SIGKILL crash lifecycle and CLI surfaces', () => {
  test('reports orphaned holds distinctly from active holds after SIGKILL and records interrupted recovery in history', async () => {
    const node = await createIsolatedManagedNode();
    const readyFile = path.join(node.targetRoot, 'paused.ready');
    const standPauseUrl = new URL('../src/node/memory/stand-pause.ts', import.meta.url)
      .href;
    const childScript = `
      import { writeFile } from 'node:fs/promises';
      import { pauseStandsForRun } from ${JSON.stringify(standPauseUrl)};
      const running = new Set(['dev-frontend']);
      await pauseStandsForRun({
        memory: ${JSON.stringify(POLICY)},
        pm2: {
          online: async (names) => names.filter((n) => running.has(n)),
          fallen: async () => [],
          held: async () => ['dev-frontend', 'dev-backend'],
          stop: async (names) => { for (const n of names) running.delete(n); },
          start: async (names) => { for (const n of names) running.add(n); },
        },
        report: () => {},
        records: ${JSON.stringify(node.recordsDirectory)},
        runContext: {
          admissionId: '55555555-5555-4555-8555-555555555555',
          label: 'killed-gate',
          project: 'crash-demo',
          kind: 'gate',
        },
      });
      await writeFile(${JSON.stringify(readyFile)}, 'ready');
      setInterval(() => {}, 60_000);
    `;

    const child = spawnUnderTest([process.execPath, '-e', childScript], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const childPid = child.pid;
    try {
      await until(() => Bun.file(readyFile).exists(), 15_000, 'child wrote pause record');
      child.kill('SIGKILL');
      await child.exited;
    } finally {
      await stopProcessGroup(child);
    }

    /* Populate matching project/kind history so orphaned ETA === null is a true negative control. */
    await writeRunProgressHistory(
      node.progressRoot,
      {
        schema: RUN_PROGRESS_HISTORY_SCHEMA,
        project: 'crash-demo',
        planDigest: computeRunPlanDigest('gate', [{ name: 'gate', wave: 1 }]),
        kind: 'gate',
        completedAt: '2026-12-03T04:00:00.000Z',
        totalDurationMs: 180_000,
        steps: [{ name: 'gate', wave: 1, durationMs: 180_000 }],
      },
      'private',
    );

    /* Before recovery: readNodeMemoryPauses and devkit stand-pauses report orphaned distinctly from active. */
    const orphanedSnapshot = await readNodeMemoryPauses({
      profileFile: node.profileFile,
    });
    expect(orphanedSnapshot.status).toBe('ok');
    if (orphanedSnapshot.status === 'ok') {
      expect(orphanedSnapshot.pauses).toMatchObject([
        {
          pid: childPid,
          stands: ['dev-frontend'],
          state: 'orphaned',
          admissionId: '55555555-5555-4555-8555-555555555555',
          label: 'killed-gate',
          project: 'crash-demo',
          kind: 'gate',
          reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
          expectedDurationMs: null,
          expectedReturnAt: null,
        },
      ]);
    }

    const cliOut: string[] = [];
    const cliCode = await runDevkitCli({
      args: ['stand-pauses', 'dev-frontend'],
      stdout: (text) => cliOut.push(text),
      stderr: () => {},
      location: { targetRoot: node.targetRoot },
    });
    expect(cliCode).toBe(0);
    const rendered = cliOut.join('');
    expect(rendered).toContain('Orphaned holds (pausing process already exited');
    expect(rendered).not.toContain('Active holds:');
    expect(rendered).toContain('killed-gate');
    expect(rendered).toContain('crash-demo');
    expect(rendered).toContain('Recovery pending');
    expect(rendered).toContain('wait for the next admitted run to settle these stands');
    expect(rendered).not.toContain('bun run status');

    /* After recovery: stand is restarted, record + context removed, and history carries interrupted: true. */
    const recoverPm2 = memoryPm2([]);
    const recovered = await recoverReleaseMemoryPause({
      records: node.recordsDirectory,
      pm2: recoverPm2.pm2,
      report: () => {},
    });
    expect(recovered).toEqual(['dev-frontend']);
    expect(recoverPm2.calls).toEqual(['start:dev-frontend']);
    expect(
      (await readdir(node.recordsDirectory)).filter((entry) => entry.endsWith('.json')),
    ).toEqual([]);
    expect(
      await readdir(path.join(node.recordsDirectory, PAUSE_CONTEXT_DIRECTORY)),
    ).toEqual([]);
    expect(await readPauseHistory(node.recordsDirectory)).toMatchObject([
      {
        pid: childPid,
        admissionId: '55555555-5555-4555-8555-555555555555',
        label: 'killed-gate',
        project: 'crash-demo',
        kind: 'gate',
        interrupted: true,
        outcome: 'returned',
        detail: 'recovered-after-owner-exit',
        stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
      },
    ]);

    /* CLI shows history with [interrupted] tag after recovery. */
    const afterOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '12'],
        stdout: (text) => afterOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(afterOut.join('')).toContain('History (last 12h):');
    expect(afterOut.join('')).toContain('[interrupted]');
    expect(afterOut.join('')).toContain('killed-gate');
  });

  test('devkit stand-pauses supports stand filter, --hours, --json, and empty/unmanaged states', async () => {
    const node = await createIsolatedManagedNode();
    const fake = memoryPm2(['dev-frontend', 'dev-backend']);
    const session = await pauseStandsForRun({
      memory: POLICY,
      pm2: fake.pm2,
      report: () => {},
      records: node.recordsDirectory,
      runContext: {
        admissionId: '66666666-6666-4666-8666-666666666666',
        label: 'verify-run',
        project: 'shop-app',
        kind: 'verify',
      },
    });

    const jsonOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', 'dev-frontend', '--hours', '6', '--json'],
        stdout: (text) => jsonOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonOut.join(''));
    expect(parsed.status).toBe('ok');
    expect(parsed.pauses).toHaveLength(1);
    expect(parsed.configuredStands).toEqual([
      { name: 'dev-frontend', reason: 'dev server holds 3 GiB' },
    ]);

    const humanOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => humanOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(humanOut.join('')).toContain('Active holds:');
    expect(humanOut.join('')).toContain('Do not start manually while held');
    expect(humanOut.join('')).toContain('verify-run');

    await session.restore();

    /* Unmanaged isolated node answers cleanly with exit 0. */
    const unmanagedRoot = await tempRoot('devkit-stand-pauses-unmanaged-');
    const unmanagedOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => unmanagedOut.push(text),
        stderr: () => {},
        location: { targetRoot: unmanagedRoot },
      }),
    ).toBe(0);
    expect(unmanagedOut.join('')).toContain('unmanaged');
  });

  test('node-stand-pauses-read answers --help, rejects path/unknown flags, and fails closed on corrupt files', async () => {
    const out: string[] = [];
    const errors: string[] = [];
    expect(
      await runNodeMulticall({
        command: 'node-stand-pauses-read',
        args: ['--help'],
        write: (text) => out.push(text),
        writeError: (text) => errors.push(text),
      }),
    ).toBe(0);
    expect(out.join('')).toStartWith('usage: node-stand-pauses-read');

    for (const badArgs of [
      ['--records-directory', '/tmp'],
      ['--profile', '/etc/stitchdevkit/apps-profile.json'],
      ['--hours', '0'],
    ]) {
      errors.length = 0;
      expect(
        await runNodeMulticall({
          command: 'node-stand-pauses-read',
          args: badArgs,
          write: () => {},
          writeError: (text) => errors.push(text),
        }),
      ).toBe(2);
      expect(errors.join('')).toContain('node-stand-pauses-read:');
    }

    /* Corrupt history.jsonl fails closed with status: unavailable and exit 1. */
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    await writeFile(path.join(node.recordsDirectory, 'history.jsonl'), '{not-json\n');
    const badHistoryOut: string[] = [];
    expect(
      await runNodeStandPausesRead({
        args: ['--json'],
        profileFile: node.profileFile,
        write: (text) => badHistoryOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(badHistoryOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });

    /* Corrupt release-memory.json fails closed with policy-unreadable and exit 1. */
    const badPolicyNode = await createIsolatedManagedNode();
    await writeFile(
      path.join(badPolicyNode.policyDirectory, 'release-memory.json'),
      JSON.stringify({ schema: 'release-memory/v1', pausePm2: [] }),
    );
    const badPolicyOut: string[] = [];
    expect(
      await runNodeStandPausesRead({
        args: ['--json'],
        profileFile: badPolicyNode.profileFile,
        write: (text) => badPolicyOut.push(text),
      }),
    ).toBe(1);
    expect(JSON.parse(badPolicyOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'policy-unreadable',
    });
  });

  test('non-root reader reads pause files and fails closed on unreadable history or pause record', async () => {
    const readerPath = path.resolve(
      import.meta.dir,
      '../src/node/memory/stand-pauses-read-cli.ts',
    );
    const standPausePath = path.resolve(
      import.meta.dir,
      '../src/node/memory/stand-pause.ts',
    );
    const probeSource = `
      import { chmod, mkdir, writeFile } from 'node:fs/promises';
      import os from 'node:os';
      import path from 'node:path';
      import { pauseStandsForRun, RELEASE_MEMORY_PAUSES } from ${JSON.stringify(standPausePath)};
      import { runNodeStandPausesRead } from ${JSON.stringify(readerPath)};

      const root = path.join(os.tmpdir(), 'stand-pauses-unpriv-case');
      const recordsDirectory = path.join(root, RELEASE_MEMORY_PAUSES);
      const policyDirectory = path.join(root, 'policy');
      await mkdir(policyDirectory, { recursive: true });
      await writeFile(
        path.join(policyDirectory, 'release-memory.json'),
        ${JSON.stringify(`${JSON.stringify(POLICY)}\n`)},
      );
      const online = new Set(['dev-frontend']);
      const session = await pauseStandsForRun({
        memory: ${JSON.stringify(POLICY)},
        pm2: {
          online: async (names) => names.filter((n) => online.has(n)),
          fallen: async () => [],
          held: async () => ['dev-frontend', 'dev-backend'],
          stop: async (names) => { for (const n of names) online.delete(n); },
          start: async (names) => { for (const n of names) online.add(n); },
        },
        report: () => {},
        records: recordsDirectory,
        runContext: {
          admissionId: '77777777-7777-4777-8777-777777777777',
          label: 'unpriv-check',
          project: 'demo-app',
          kind: 'test',
        },
      });
      await session.restore();

      const runRead = async () => {
        let out = '';
        const code = await runNodeStandPausesRead({
          args: ['--json'],
          recordsDirectory,
          policyDirectory,
          write: (text) => { out += text; },
        });
        return { code, snapshot: JSON.parse(out) };
      };

      const readable = await runRead();
      const historyFile = path.join(recordsDirectory, 'history.jsonl');
      const pauseFile = path.join(recordsDirectory, \`\${process.pid}.json\`);
      let unreadableHistory;
      await chmod(historyFile, 0o000);
      try {
        unreadableHistory = await runRead();
      } finally {
        await chmod(historyFile, 0o640);
      }
      let unreadablePause;
      await chmod(pauseFile, 0o000);
      try {
        unreadablePause = await runRead();
      } finally {
        await chmod(pauseFile, 0o640);
      }
      console.log(JSON.stringify({ readable, unreadableHistory, unreadablePause }));
    `;

    const ProbeOutcomeSchema = z.strictObject({
      code: z.int(),
      snapshot: NodeMemoryPauseSnapshotSchema,
    });
    const ProbeResultSchema = z.strictObject({
      readable: ProbeOutcomeSchema,
      unreadableHistory: ProbeOutcomeSchema,
      unreadablePause: ProbeOutcomeSchema,
    });
    const result = ProbeResultSchema.parse(await runUnprivileged(probeSource));
    expect(result.readable.code).toBe(0);
    expect(result.readable.snapshot.status).toBe('ok');
    if (result.readable.snapshot.status === 'ok') {
      expect(result.readable.snapshot.pauses).toHaveLength(1);
      expect(result.readable.snapshot.history).toHaveLength(1);
    }
    expect(result.unreadableHistory.code).toBe(1);
    expect(result.unreadableHistory.snapshot).toMatchObject({
      status: 'unavailable',
      reason: 'records-unreadable',
    });
    expect(result.unreadablePause.code).toBe(1);
    expect(result.unreadablePause.snapshot).toMatchObject({
      status: 'unavailable',
      reason: 'records-unreadable',
    });
  });

  test('devkit stand-pauses exits 2 on invalid flags and exits 1 on unavailable snapshots', async () => {
    const node = await createIsolatedManagedNode();
    for (const badArgs of [
      ['stand-pauses', '--hours', '0'],
      ['stand-pauses', '--hours', 'abc'],
      ['stand-pauses', '--unknown-flag'],
    ]) {
      const errOut: string[] = [];
      const code = await runDevkitCli({
        args: badArgs,
        stdout: () => {},
        stderr: (text) => errOut.push(text),
        location: { targetRoot: node.targetRoot },
      });
      expect(code).toBe(2);
      expect(errOut.join('').length).toBeGreaterThan(0);
    }

    await mkdir(node.recordsDirectory, { recursive: true });
    await writeFile(path.join(node.recordsDirectory, 'history.jsonl'), '{corrupt\n');

    const humanOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => humanOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(1);
    expect(humanOut.join('')).toContain('Stand pauses unavailable (record-invalid)');

    const jsonOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--json'],
        stdout: (text) => jsonOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(1);
    expect(JSON.parse(jsonOut.join(''))).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });
  });

  test('readNodeMemoryPauses skips a pause record that vanishes concurrently between readdir and read', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const pausedAt = '2026-12-03T05:00:00.000Z';
    await writePause(path.join(node.recordsDirectory, '10001.json'), {
      schema: 'release-memory-pause/v1',
      pid: 10_001,
      process: own.instance,
      stands: ['dev-frontend'],
      pausedAt,
    });
    await writePause(path.join(node.recordsDirectory, '10002.json'), {
      schema: 'release-memory-pause/v1',
      pid: 10_002,
      process: own.instance,
      stands: ['dev-backend'],
      pausedAt,
    });

    const snapshot = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async (pid) => {
        if (pid === 10_001) {
          await rm(path.join(node.recordsDirectory, '10002.json'), { force: true });
        }
        return 'running';
      },
    });
    expect(snapshot.status).toBe('ok');
    if (snapshot.status === 'ok') {
      expect(snapshot.pauses).toHaveLength(1);
      expect(snapshot.pauses[0]?.pid).toBe(10_001);
      expect(snapshot.pauses[0]?.stands).toEqual(['dev-frontend']);
    }
  });

  test('0.298.x compatibility: reads pause without context sidecar using readNodeQueue holder and release-memory.json reasons', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const admitted = await admitRun({
      stateRoot: node.stateRoot,
      concurrentRuns: 1,
      label: 'legacy-gate',
      project: 'legacy-app',
      kind: 'gate',
    });
    expect(admitted.status).toBe('admitted');
    if (admitted.status !== 'admitted') return;

    try {
      await writePause(path.join(node.recordsDirectory, `${process.pid}.json`), {
        schema: 'release-memory-pause/v1',
        pid: process.pid,
        process: own.instance,
        stands: ['dev-frontend'],
        pausedAt: '2026-12-03T05:00:00.000Z',
      });

      const snapshot = await readNodeMemoryPauses({
        profileFile: node.profileFile,
      });
      expect(snapshot.status).toBe('ok');
      if (snapshot.status === 'ok') {
        expect(snapshot.pauses).toHaveLength(1);
        expect(snapshot.pauses[0]).toMatchObject({
          pid: process.pid,
          state: 'active',
          admissionId: admitted.admissionId,
          label: 'legacy-gate',
          project: 'legacy-app',
          kind: 'gate',
          reasons: { 'dev-frontend': 'dev server holds 3 GiB' },
        });
      }
    } finally {
      await admitted.release();
    }
  });

  test('rejects stale recycled-PID context sidecars on pausedAt or startId mismatch and fails closed on corrupt context', async () => {
    const node = await createIsolatedManagedNode();
    await mkdir(node.recordsDirectory, { recursive: true });
    const own = await observeProcessInstance(process.pid);
    expect(own.state).toBe('observed');
    if (own.state !== 'observed') return;

    const pauseA: ReleaseMemoryPause = {
      schema: 'release-memory-pause/v1',
      pid: process.pid,
      process: own.instance,
      stands: ['dev-frontend'],
      pausedAt: '2026-12-03T05:10:00.000Z',
    };
    await writePause(path.join(node.recordsDirectory, `${process.pid}.json`), pauseA);

    /* Case 1: pausedAt mismatch (stale sidecar from an earlier pause by same PID). */
    await writePauseContext(node.recordsDirectory, {
      schema: 'release-memory-pause-context/v1',
      pid: process.pid,
      process: own.instance,
      pausedAt: '2026-12-03T04:00:00.000Z',
      admissionId: '99999999-9999-4999-8999-999999999999',
      label: 'stale-paused-at-run',
      project: 'stale-project',
      kind: 'release',
      reasons: { 'dev-frontend': 'stale reason' },
    });
    expect(await readPauseContext(node.recordsDirectory, pauseA)).toBeNull();
    const mismatchPausedAt = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(mismatchPausedAt.status).toBe('ok');
    if (mismatchPausedAt.status === 'ok') {
      expect(mismatchPausedAt.pauses[0]?.label).toBeNull();
      expect(mismatchPausedAt.pauses[0]?.reasons).toEqual({
        'dev-frontend': 'dev server holds 3 GiB',
      });
    }

    /* Case 2: process.startId mismatch (stale sidecar from a recycled PID). */
    await writePauseContext(node.recordsDirectory, {
      schema: 'release-memory-pause-context/v1',
      pid: process.pid,
      process: {
        ...own.instance,
        startId: own.instance.startId === '1' ? '2' : '1',
      },
      pausedAt: pauseA.pausedAt,
      admissionId: '99999999-9999-4999-8999-999999999999',
      label: 'stale-recycled-pid-run',
      project: 'stale-project',
      kind: 'release',
      reasons: { 'dev-frontend': 'stale recycled reason' },
    });
    expect(await readPauseContext(node.recordsDirectory, pauseA)).toBeNull();
    const mismatchStartId = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(mismatchStartId.status).toBe('ok');
    if (mismatchStartId.status === 'ok') {
      expect(mismatchStartId.pauses[0]?.label).toBeNull();
      expect(mismatchStartId.pauses[0]?.reasons).toEqual({
        'dev-frontend': 'dev server holds 3 GiB',
      });
    }

    /* Case 3: corrupt context/<pid>.json fails closed with record-invalid. */
    await writeFile(
      path.join(node.recordsDirectory, PAUSE_CONTEXT_DIRECTORY, `${process.pid}.json`),
      '{corrupt-context',
    );
    const corruptContext = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      owner: async () => 'running',
    });
    expect(corruptContext).toMatchObject({
      status: 'unavailable',
      reason: 'record-invalid',
    });
  });

  test('filters pause history by historyWindowMs and --hours', async () => {
    const node = await createIsolatedManagedNode();
    const nowMs = Date.now();
    const hourMs = 60 * 60 * 1_000;
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 40_001,
          admissionId: null,
          label: 'old-run',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
          pausedAt: new Date(nowMs - 10 * hourMs - 10_000).toISOString(),
          endedAt: new Date(nowMs - 10 * hourMs).toISOString(),
          interrupted: false,
          outcome: 'returned',
          detail: null,
        },
        {
          schema: 'release-memory-pause-history/v1',
          pid: 40_002,
          admissionId: null,
          label: 'recent-run',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
          pausedAt: new Date(nowMs - 2 * hourMs - 10_000).toISOString(),
          endedAt: new Date(nowMs - 2 * hourMs).toISOString(),
          interrupted: false,
          outcome: 'returned',
          detail: null,
        },
      ],
      { nowMs },
    );

    const shortWindow = await readNodeMemoryPauses({
      recordsDirectory: node.recordsDirectory,
      policyDirectory: node.policyDirectory,
      historyWindowMs: 4 * hourMs,
      now: () => new Date(nowMs),
    });
    expect(shortWindow.status).toBe('ok');
    if (shortWindow.status === 'ok') {
      expect(shortWindow.history.map((entry) => entry.label)).toEqual(['recent-run']);
    }

    const cliShortOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '4', '--json'],
        stdout: (text) => cliShortOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(
      JSON.parse(cliShortOut.join('')).history.map(
        (entry: { label: string | null }) => entry.label,
      ),
    ).toEqual(['recent-run']);

    const cliLongOut: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses', '--hours', '12', '--json'],
        stdout: (text) => cliLongOut.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    expect(
      JSON.parse(cliLongOut.join('')).history.map(
        (entry: { label: string | null }) => entry.label,
      ),
    ).toEqual(['recent-run', 'old-run']);
  });

  test('devkit stand-pauses and apps doctor signal unrecovered left-down and orphaned stands, and clear once returned', async () => {
    const node = await createIsolatedManagedNode();
    const nowMs = Date.parse('2026-12-03T10:00:00.000Z');
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_001,
          admissionId: null,
          label: 'broken-restore',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
          pausedAt: '2026-12-03T09:50:00.000Z',
          endedAt: '2026-12-03T09:55:00.000Z',
          interrupted: true,
          outcome: 'left-down',
          detail: 'restore-start-failed: pm2 unavailable',
        },
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_002,
          admissionId: null,
          label: 'removed-app',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-backend', reason: 'dev API holds 1 GiB' }],
          pausedAt: '2026-12-03T09:50:00.000Z',
          endedAt: '2026-12-03T09:56:00.000Z',
          interrupted: false,
          outcome: 'left-down',
          detail: 'left-pm2',
        },
      ],
      { nowMs },
    );

    const outUnrecovered: string[] = [];
    expect(
      await runDevkitCli({
        args: ['stand-pauses'],
        stdout: (text) => outUnrecovered.push(text),
        stderr: () => {},
        location: { targetRoot: node.targetRoot },
      }),
    ).toBe(0);
    const renderedUnrecovered = outUnrecovered.join('');
    expect(renderedUnrecovered).toContain('Unrecovered stands');
    expect(renderedUnrecovered).toContain('dev-frontend');
    expect(renderedUnrecovered).toContain('restore-start-failed: pm2 unavailable');

    const fakeOperator: Parameters<typeof hostAppsDoctor>[0] = {
      snapshot: async () =>
        HostAppsSnapshotSchema.parse({
          schema: 'host-apps-snapshot/v2',
          outcome: 'ok',
          capturedAt: '2026-12-03T10:00:00.000Z',
          catalogRevision: 1,
          revisionSha256: 'a'.repeat(64),
          rows: [],
          errors: [],
        }),
      eventEvidence: async () => ({ status: 'ok', events: [] }),
      pendingRestartIntents: async () => [],
      releasesOfAnotherIdentity: async () => [],
    };
    const doctorOptions = {
      gitVersion: async () => 'git version 2.43.0',
      measureOutsideQueue: async () => [],
    };

    const degradedByLeftDown = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: () =>
        readNodeMemoryPauses({
          recordsDirectory: node.recordsDirectory,
          policyDirectory: node.policyDirectory,
          now: () => new Date(nowMs),
        }),
    });
    expect(degradedByLeftDown.status).toBe('degraded');
    expect(degradedByLeftDown.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: [],
      unrecoveredStands: [
        {
          name: 'dev-frontend',
          endedAt: '2026-12-03T09:55:00.000Z',
          detail: 'restore-start-failed: pm2 unavailable',
        },
      ],
    });

    /* Negative control: once a later returned event arrives for dev-frontend, doctor returns to ok. */
    await appendPauseHistory(
      node.recordsDirectory,
      [
        {
          schema: 'release-memory-pause-history/v1',
          pid: 50_001,
          admissionId: null,
          label: 'broken-restore',
          project: 'demo-app',
          kind: 'gate',
          stands: [{ name: 'dev-frontend', reason: 'dev server holds 3 GiB' }],
          pausedAt: '2026-12-03T09:50:00.000Z',
          endedAt: '2026-12-03T09:58:00.000Z',
          interrupted: true,
          outcome: 'returned',
          detail: 'recovered-after-owner-exit',
        },
      ],
      { nowMs },
    );
    const recoveredDoctor = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: () =>
        readNodeMemoryPauses({
          recordsDirectory: node.recordsDirectory,
          policyDirectory: node.policyDirectory,
          now: () => new Date(nowMs),
        }),
    });
    expect(recoveredDoctor.status).toBe('ok');
    expect(recoveredDoctor.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: [],
      unrecoveredStands: [],
    });

    /* Orphaned hold degrades doctor, whereas active hold stays ok. */
    const degradedByOrphan = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: '2026-12-03T10:00:00.000Z',
        configuredStands: [],
        history: [],
        pauses: [
          {
            pid: 99_999,
            stands: ['dev-frontend'],
            pausedAt: '2026-12-03T09:50:00.000Z',
            returnedAt: null,
            state: 'orphaned',
            admissionId: null,
            label: 'dead-run',
            project: 'demo-app',
            kind: 'gate',
            reasons: {},
            expectedDurationMs: null,
            expectedReturnAt: null,
          },
        ],
      }),
    });
    expect(degradedByOrphan.status).toBe('degraded');
    expect(degradedByOrphan.standPauses).toMatchObject({
      status: 'ok',
      orphanedStands: ['dev-frontend'],
    });

    const healthyWithActive = await hostAppsDoctor(fakeOperator, {
      ...doctorOptions,
      readMemoryPauses: async () => ({
        status: 'ok',
        observedAt: '2026-12-03T10:00:00.000Z',
        configuredStands: [],
        history: [],
        pauses: [
          {
            pid: process.pid,
            stands: ['dev-frontend'],
            pausedAt: '2026-12-03T09:59:00.000Z',
            returnedAt: null,
            state: 'active',
            admissionId: null,
            label: 'live-run',
            project: 'demo-app',
            kind: 'gate',
            reasons: {},
            expectedDurationMs: null,
            expectedReturnAt: null,
          },
        ],
      }),
    });
    expect(healthyWithActive.status).toBe('ok');
    expect(healthyWithActive.standPauses).toMatchObject({
      status: 'ok',
      activeStands: ['dev-frontend'],
      orphanedStands: [],
    });
  });
});
