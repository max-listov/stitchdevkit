import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  NodeQueueSnapshotSchema,
  readNodeQueue,
  readNodeRunProgress,
} from 'stitchdevkit/release/run-observation';
import {
  collectProcess,
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_RUN_QUEUE_ENVIRONMENT } from '../src/node/held-run.ts';
import { runNodePolicyCli } from '../src/node/policy/cli.ts';
import { NODE_RUN_QUEUE_POLICY_FILE } from '../src/node/run-queue-policy.ts';

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

function cleanEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...Bun.env, ...overrides }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

async function createQueueOnlyNode(concurrentRuns = 1): Promise<{
  nodeRoot: string;
  profileFile: string;
  stateRoot: string;
  policyFile: string;
  projectRoot: string;
}> {
  const nodeRoot = await tempRoot('lightweight-queue-node-');
  const paths = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const stateRoot = path.join(nodeRoot, 'queue-state');
  const configDir = path.dirname(paths.profileFile);
  await mkdir(configDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  const policyFile = path.join(configDir, NODE_RUN_QUEUE_POLICY_FILE);
  await writeFile(
    policyFile,
    `${JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns, stateRoot }, null, 2)}\n`,
  );
  const projectRoot = await tempRoot('lightweight-queue-project-');
  await writeFile(
    path.join(projectRoot, '.passport.json'),
    `${JSON.stringify({
      schemaVersion: 1,
      identity: {
        repositoryId: 'example/demo-app',
        project: 'demo-app',
        policy: 'own-private',
      },
    })}\n`,
  );
  return {
    nodeRoot,
    profileFile: paths.profileFile,
    stateRoot,
    policyFile,
    projectRoot,
  };
}

describe('lightweight file-lock run queue without Linux cgroups', () => {
  test('serializes concurrent devkit-run processes, exposes holders and waiters in readNodeQueue, and links run-progress by admissionId', async () => {
    const { nodeRoot, profileFile, projectRoot } = await createQueueOnlyNode(1);
    const syncDir = await tempRoot('lightweight-queue-sync-');
    const firstReady = path.join(syncDir, 'first.ready');
    const firstGo = path.join(syncDir, 'first.go');
    const timeline = path.join(syncDir, 'timeline.log');
    const env = cleanEnv({
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      DEVKIT_NODE_RUN: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      DEVKIT_RUN_PROGRESS: undefined,
    });

    const firstScript = `
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      import { openRunProgress } from ${JSON.stringify(path.resolve(import.meta.dir, '../../src/run-progress.ts'))};
      const progress = await openRunProgress({
        kind: 'gate',
        label: 'first-gate',
        steps: [{ name: 'unit', wave: 1 }],
      });
      await progress.startStep('unit');
      appendFileSync(${JSON.stringify(timeline)}, 'first:start\\n');
      writeFileSync(${JSON.stringify(firstReady)}, '1');
      while (!existsSync(${JSON.stringify(firstGo)})) {
        await Bun.sleep(20);
      }
      appendFileSync(${JSON.stringify(timeline)}, 'first:end\\n');
      await progress.finishStep('unit', 'passed');
      await progress.finish('passed');
    `;
    const first = spawnUnderTest(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'first-run',
        '--kind',
        'gate',
        '--',
        process.execPath,
        '-e',
        firstScript,
      ],
      { cwd: projectRoot, env, stdout: 'pipe', stderr: 'pipe' },
    );
    let second: ReturnType<typeof spawnUnderTest<'ignore', 'pipe', 'pipe'>> | null = null;
    try {
      await until(
        async () => {
          const snap = await readNodeQueue({ profileFile });
          return (
            snap.status === 'ok' &&
            snap.holders.length === 1 &&
            (await Bun.file(firstReady).exists())
          );
        },
        15_000,
        'first run to acquire queue-only slot',
      );

      /* --no-wait refuses immediately with exit 75 while slot is held. */
      const noWait = await runProcess(
        [
          process.execPath,
          RUN_PLACE_CLI,
          '--label',
          'impatient-run',
          '--kind',
          'test',
          '--no-wait',
          '--',
          process.execPath,
          '-e',
          'process.exit(0)',
        ],
        projectRoot,
        { environment: env },
      );
      expect(noWait.exitCode).toBe(75);
      expect(noWait.stderr).toContain('run-admission-full');

      /* Start a waiting second run and verify both holder and waiter in readNodeQueue + progress linkage. */
      const secondScript = `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(timeline)}, 'second:start\\n');
        appendFileSync(${JSON.stringify(timeline)}, 'second:end\\n');
      `;
      second = spawnUnderTest(
        [
          process.execPath,
          RUN_PLACE_CLI,
          '--label',
          'second-run',
          '--kind',
          'test',
          '--wait',
          '60',
          '--',
          process.execPath,
          '-e',
          secondScript,
        ],
        { cwd: projectRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );

      await until(
        async () => {
          const snap = await readNodeQueue({ profileFile });
          return snap.status === 'ok' && snap.waiters.length === 1;
        },
        15_000,
        'second run to appear in waiters',
      );

      const queueSnap = NodeQueueSnapshotSchema.parse(
        await readNodeQueue({ profileFile }),
      );
      expect(queueSnap.status).toBe('ok');
      if (queueSnap.status !== 'ok') return;
      expect(queueSnap.concurrentRuns).toBe(1);
      expect(queueSnap.holders).toHaveLength(1);
      expect(queueSnap.holders[0]).toMatchObject({
        label: 'first-run',
        project: 'demo-app',
        kind: 'gate',
        scope: null,
        memoryMb: null,
      });
      expect(queueSnap.waiters).toHaveLength(1);
      expect(queueSnap.waiters[0]).toMatchObject({
        position: 1,
        label: 'second-run',
        project: 'demo-app',
        kind: 'test',
        scope: null,
      });

      /* run-progress/v1 links by the exact holder admissionId. */
      const progressSnap = await readNodeRunProgress({ profileFile });
      expect(progressSnap.status).toBe('ok');
      if (progressSnap.status !== 'ok') return;
      expect(progressSnap.runs[0]?.admissionId).toBe(queueSnap.holders[0]?.id);
      expect(progressSnap.runs[0]?.currentStep?.name).toBe('unit');

      /* Release the first run and verify strict sequential execution. */
      await writeFile(firstGo, '1');
      const [firstResult, secondResult] = await Promise.all([
        collectProcess(first),
        collectProcess(second),
      ]);
      expect(firstResult.exitCode).toBe(0);
      expect(secondResult.exitCode).toBe(0);
      const events = (await readFile(timeline, 'utf8')).trim().split('\n');
      expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);

      const afterSnap = await readNodeQueue({ profileFile });
      expect(afterSnap.status).toBe('ok');
      if (afterSnap.status !== 'ok') return;
      expect(afterSnap.holders).toEqual([]);
      expect(afterSnap.waiters).toEqual([]);
    } finally {
      await stopProcessGroup(first);
      if (second) await stopProcessGroup(second);
    }
  });

  test('passes re-entrant nested devkit-run through without deadlocking or taking a second slot, and ignores stale markers', async () => {
    const { nodeRoot, profileFile, projectRoot } = await createQueueOnlyNode(1);
    const captureFile = path.join(
      await tempRoot('lightweight-reentrant-'),
      'marker.json',
    );
    const env = cleanEnv({
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      DEVKIT_NODE_RUN: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      DEVKIT_RUN_PROGRESS: undefined,
    });

    const innerProbe = `
      import { writeFileSync } from 'node:fs';
      import { readNodeQueue } from ${JSON.stringify(path.resolve(import.meta.dir, '../src/run/node-queue.ts'))};
      const snap = await readNodeQueue({ profileFile: ${JSON.stringify(profileFile)} });
      if (snap.status !== 'ok' || snap.holders.length !== 1) {
        throw new Error('expected exactly one held slot during nested run: ' + JSON.stringify(snap));
      }
      writeFileSync(${JSON.stringify(captureFile)}, process.env[${JSON.stringify(NODE_RUN_QUEUE_ENVIRONMENT)}] ?? '');
    `;

    const nested = await runProcess(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'outer-gate',
        '--kind',
        'gate',
        '--',
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'inner-check',
        '--kind',
        'quality',
        '--no-wait',
        '--',
        process.execPath,
        '-e',
        innerProbe,
      ],
      projectRoot,
      { environment: env },
    );
    expect(nested.exitCode).toBe(0);

    /* Negative control: a stale DEVKIT_NODE_RUN_QUEUE after outer exits cannot bypass the queue. */
    const staleMarker = await readFile(captureFile, 'utf8');
    expect(staleMarker.length).toBeGreaterThan(0);
    const syncDir = await tempRoot('lightweight-stale-');
    const blockerReady = path.join(syncDir, 'blocker.ready');
    const blockerGo = path.join(syncDir, 'blocker.go');
    const blocker = spawnUnderTest(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'real-holder',
        '--kind',
        'gate',
        '--',
        process.execPath,
        '-e',
        `import { existsSync, writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(blockerReady)}, '1'); while (!existsSync(${JSON.stringify(blockerGo)})) { await Bun.sleep(20); }`,
      ],
      { cwd: projectRoot, env, stdout: 'pipe', stderr: 'pipe' },
    );
    try {
      await until(() => Bun.file(blockerReady).exists(), 15_000, 'blocker to hold slot');
      const spoofed = await runProcess(
        [
          process.execPath,
          RUN_PLACE_CLI,
          '--label',
          'stale-marker-run',
          '--kind',
          'test',
          '--no-wait',
          '--',
          process.execPath,
          '-e',
          'process.exit(0)',
        ],
        projectRoot,
        {
          environment: {
            ...env,
            [NODE_RUN_QUEUE_ENVIRONMENT]: staleMarker,
          },
        },
      );
      expect(spoofed.exitCode).toBe(75);
      expect(spoofed.stderr).toContain('run-admission-full');
    } finally {
      await writeFile(blockerGo, '1');
      await collectProcess(blocker);
      await stopProcessGroup(blocker);
    }
  });

  test('reclaims slot immediately after SIGKILL of the holder so a waiting run proceeds', async () => {
    const { nodeRoot, profileFile, projectRoot } = await createQueueOnlyNode(1);
    const syncDir = await tempRoot('lightweight-sigkill-');
    const holderReady = path.join(syncDir, 'holder.ready');
    const waiterRan = path.join(syncDir, 'waiter.ran');
    const env = cleanEnv({
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      DEVKIT_NODE_RUN: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      DEVKIT_RUN_PROGRESS: undefined,
    });

    const victim = spawnUnderTest(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'victim-run',
        '--kind',
        'gate',
        '--',
        process.execPath,
        '-e',
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(holderReady)}, '1'); await new Promise(() => {});`,
      ],
      { cwd: projectRoot, env, stdout: 'pipe', stderr: 'pipe' },
    );
    let waiter: ReturnType<typeof spawnUnderTest<'ignore', 'pipe', 'pipe'>> | null = null;
    try {
      await until(() => Bun.file(holderReady).exists(), 15_000, 'victim holder to start');

      waiter = spawnUnderTest(
        [
          process.execPath,
          RUN_PLACE_CLI,
          '--label',
          'successor-run',
          '--kind',
          'test',
          '--wait',
          '30',
          '--',
          process.execPath,
          '-e',
          `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(waiterRan)}, 'ok');`,
        ],
        { cwd: projectRoot, env, stdout: 'pipe', stderr: 'pipe' },
      );

      await until(
        async () => {
          const snap = await readNodeQueue({ profileFile });
          return snap.status === 'ok' && snap.waiters.length === 1;
        },
        15_000,
        'waiter to enter queue before SIGKILL',
      );

      /* Kill the holder abruptly with SIGKILL (no JS cleanup runs; child stays alive until finally). */
      victim.kill('SIGKILL');
      await victim.exited;

      const successorResult = await collectProcess(waiter);
      expect(successorResult.exitCode).toBe(0);
      expect(await readFile(waiterRan, 'utf8')).toBe('ok');

      const finalSnap = await readNodeQueue({ profileFile });
      expect(finalSnap.status).toBe('ok');
      if (finalSnap.status !== 'ok') return;
      expect(finalSnap.holders).toEqual([]);
      expect(finalSnap.waiters).toEqual([]);
    } finally {
      await stopProcessGroup(victim);
      if (waiter) await stopProcessGroup(waiter);
    }
  });

  test('stays unmanaged when absent, fails closed on corrupt policy, and integrates with node-policy without host-resources.json', async () => {
    const bareNodeRoot = await tempRoot('lightweight-bare-node-');
    const paths = hostAppsPlatformPaths({ targetRoot: bareNodeRoot });
    const projectRoot = await tempRoot('lightweight-bare-project-');

    /* Absent queue policy -> unmanaged. */
    const bareQueue = await readNodeQueue({ profileFile: paths.profileFile });
    expect(bareQueue.status).toBe('unmanaged');

    const unmanagedRun = await runProcess(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'unmanaged-check',
        '--kind',
        'test',
        '--',
        process.execPath,
        '-e',
        'process.exit(0)',
      ],
      projectRoot,
      {
        environment: cleanEnv({
          [NODE_ROOT_ENVIRONMENT]: bareNodeRoot,
          DEVKIT_NODE_RUN: undefined,
          [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
        }),
      },
    );
    expect(unmanagedRun.exitCode).toBe(0);
    expect(unmanagedRun.stderr).toContain('this node declares no run envelope');

    /* node-policy write/check/show handle node-run-queue/v1 without host-resources.json or PM2. */
    const candidateDir = await tempRoot('lightweight-policy-src-');
    const candidateFile = path.join(candidateDir, NODE_RUN_QUEUE_POLICY_FILE);
    const customState = path.join(bareNodeRoot, 'custom-queue-state');
    await writeFile(
      candidateFile,
      `${JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1, stateRoot: customState }, null, 2)}\n`,
    );
    const writeLines: string[] = [];
    const writeExit = await runNodePolicyCli({
      args: ['write', '--file', candidateFile, '--to', path.dirname(paths.profileFile)],
      targetRoot: bareNodeRoot,
      write: (line) => writeLines.push(line),
    });
    expect(writeExit).toBe(0);
    expect(writeLines.join('\n')).toContain('serializes runs via file lock');

    const configuredQueue = await readNodeQueue({ profileFile: paths.profileFile });
    expect(configuredQueue.status).toBe('ok');
    if (configuredQueue.status === 'ok') {
      expect(configuredQueue.concurrentRuns).toBe(1);
    }

    /* Corrupt run-queue-policy.json fails closed as policy-unreadable, never unmanaged. */
    await writeFile(
      path.join(path.dirname(paths.profileFile), NODE_RUN_QUEUE_POLICY_FILE),
      '{ broken',
    );
    expect(await readNodeQueue({ profileFile: paths.profileFile })).toMatchObject({
      status: 'unavailable',
      reason: 'policy-unreadable',
    });
  });
});
