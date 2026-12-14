import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeQueue } from 'stitchdevkit/release/run-observation';
import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import {
  collectProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NODE_RUN_QUEUE_ENVIRONMENT } from '../src/node/held-run.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { NODE_RUN_QUEUE_POLICY_FILE } from '../src/node/run-queue-policy.ts';
import { admitRun, releaseRun } from '../src/run/admission.ts';
import {
  ageRunWaiters,
  enterRunQueue,
  RUN_WAITER_AGING_SECONDS,
  readRunWaiters,
} from '../src/run/admission-queue.ts';
import { resolveRunActor, runInitiatorOf } from '../src/run/run-origin.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { probeWhere } from './fixtures/process-owner-probe.ts';

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

const STRIPPED_ACTOR_ENV: Readonly<Record<string, undefined>> = {
  ANTIGRAVITY_CONVERSATION_ID: undefined,
  ANTIGRAVITY_APP_DATA_DIR: undefined,
  AGY_CONVERSATION_ID: undefined,
  CLAUDECODE: undefined,
  CLAUDE_CODE_ENTRYPOINT: undefined,
  CLAUDE_SESSION_ID: undefined,
  CODEX_THREAD_ID: undefined,
  CODEX_SANDBOX: undefined,
  OPENCODE_SESSION_ID: undefined,
  OPENCODE: undefined,
  STITCHMUX_SESSION: undefined,
  STITCHMUX_SESSION_ID: undefined,
  STITCHMUX_ADDRESS: undefined,
  STITCHMUX_HARNESS: undefined,
  STITCHMUX_MODEL: undefined,
  STITCHMUX_TITLE: undefined,
  STITCHMUX_SESSION_FILE: undefined,
  STITCHKIT_WORK_ORIGIN: undefined,
  DEVKIT_ACTOR: undefined,
  DEVKIT_ACTOR_HARNESS: undefined,
  DEVKIT_ACTOR_MODEL: undefined,
  DEVKIT_ACTOR_ADDRESS: undefined,
  DEVKIT_ACTOR_TITLE: undefined,
  DEVKIT_ACTOR_HUMAN: undefined,
  GITHUB_ACTIONS: undefined,
  GITHUB_ACTOR: undefined,
  GITHUB_WORKFLOW: undefined,
  GITHUB_RUN_ID: undefined,
  DEVKIT_NODE_RUN: undefined,
  [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
  DEVKIT_RUN_PROGRESS: undefined,
};

function cleanRunEnv(
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries({ ...Bun.env, ...STRIPPED_ACTOR_ENV, ...overrides }).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

async function identity(pid: number): Promise<ProcessInstance> {
  const own = await observeProcessInstance(process.pid);
  if (own.state !== 'observed')
    throw new Error('test-native-process-identity-unavailable');
  return { ...own.instance, startId: String(pid) };
}

async function node(): Promise<{ profileFile: string; stateRoot: string }> {
  const stateRoot = await tempRoot('run-origin-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
        concurrentRuns: 1,
      },
    }),
  );
  return { profileFile, stateRoot };
}

/*
 * A watcher of the node asked «what is this run and who started it» and answered by walking the
 * process tree. The run says it: its task as the caller named it, and the session that started it
 * with how far that is proven.
 */
test('the holder and the waiter carry their task and who started them', async () => {
  const { profileFile, stateRoot } = await node();
  const alive = new Set([process.pid, 8_001, 8_002]);
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const held = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'app-alpha-build',
    place: {
      project: 'app-alpha',
      unit: 'devkit-run-0123456789ab.scope',
      manager: 'system',
    },
    kind: 'build',
    task: 'app-alpha:2026-01-01-a-task.md',
    initiator: { address: 'node-a:session-one', proof: 'environment' },
    actor: {
      kind: 'agent',
      harness: 'Codex',
      model: 'model-beta',
      address: 'node-a:session-one',
      title: 'Workspace One',
    },
    ...probe,
  });
  if (held.status !== 'admitted') throw new Error('the free place was refused');
  const waiter = await enterRunQueue({
    stateRoot,
    label: 'bare-shell-gate',
    waitSeconds: 60,
    pid: 8_001,
    kind: 'gate',
    ...probe,
  });
  /* run-origin/v1 stays strict for older DevKit readers; actor lives beside it in run-actor/v1. */
  const originFile: unknown = JSON.parse(
    await readFile(
      path.join(stateRoot, 'run-places', `origin-${held.admissionId}.json`),
      'utf8',
    ),
  );
  expect(originFile).toEqual({
    schema: 'run-origin/v1',
    id: held.admissionId,
    task: 'app-alpha:2026-01-01-a-task.md',
    initiator: { address: 'node-a:session-one', proof: 'environment' },
  });
  expect(originFile).not.toHaveProperty('actor');
  const actorFile: unknown = JSON.parse(
    await readFile(
      path.join(stateRoot, 'run-places', `actor-${held.admissionId}.json`),
      'utf8',
    ),
  );
  expect(actorFile).toEqual({
    schema: 'run-actor/v1',
    id: held.admissionId,
    actor: {
      kind: 'agent',
      harness: 'Codex',
      model: 'model-beta',
      address: 'node-a:session-one',
      title: 'Workspace One',
    },
  });
  const queue = await readNodeQueue({ profileFile, ...probe });
  if (queue.status !== 'ok') throw new Error('the queue was not read');
  expect(queue.holders).toEqual([
    expect.objectContaining({
      label: 'app-alpha-build',
      kind: 'build',
      task: 'app-alpha:2026-01-01-a-task.md',
      initiator: { address: 'node-a:session-one', proof: 'environment' },
      actor: {
        kind: 'agent',
        harness: 'Codex',
        model: 'model-beta',
        address: 'node-a:session-one',
        title: 'Workspace One',
      },
    }),
  ]);
  /* Started from a shell that names no session or actor: nobody, never the address of someone else. */
  expect(queue.waiters).toEqual([
    expect.objectContaining({
      label: 'bare-shell-gate',
      task: null,
      initiator: null,
      actor: null,
    }),
  ]);
  await waiter.leave();
  await releaseRun({ stateRoot, admissionId: held.admissionId });
  /* Both origin and actor sidecars leave with the place they described. */
  expect(
    (await readdir(path.join(stateRoot, 'run-places'))).filter(
      (name) => name.startsWith('origin-') || name.startsWith('actor-'),
    ),
  ).toEqual([]);
});

test('resolveRunActor reuses resolveActorAsync across standalone agents, StitchMux and bare shells', async () => {
  const appDataDir = await tempRoot('antigravity-app-data-');
  const conversationId = 'conv-standalone-01';
  const transcriptDir = path.join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
  );
  await mkdir(transcriptDir, { recursive: true });
  await writeFile(
    path.join(transcriptDir, 'transcript.jsonl'),
    `${JSON.stringify({ type: 'turn', model: 'model-alpha-preview' })}\n`,
  );

  /* Antigravity outside StitchMux: harness, address and transcript model with initiator null. */
  const antigravityEnv = {
    ANTIGRAVITY_CONVERSATION_ID: conversationId,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
  };
  expect(runInitiatorOf(null, antigravityEnv)).toBeNull();
  expect(await resolveRunActor({ env: antigravityEnv, isInteractiveTty: false })).toEqual(
    {
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-alpha-preview',
      address: conversationId,
      title: null,
    },
  );

  /* Claude Code, Codex and OpenCode outside StitchMux. */
  expect(
    await resolveRunActor({
      env: { CLAUDECODE: '1', CLAUDE_SESSION_ID: 'sess-standalone-1' },
      isInteractiveTty: false,
    }),
  ).toEqual({
    kind: 'agent',
    harness: 'Claude Code',
    model: null,
    address: 'sess-standalone-1',
    title: null,
  });
  expect(
    await resolveRunActor({
      env: { CODEX_THREAD_ID: 'codex-thread-1' },
      isInteractiveTty: false,
    }),
  ).toEqual({
    kind: 'agent',
    harness: 'Codex',
    model: null,
    address: 'codex-thread-1',
    title: null,
  });
  expect(
    await resolveRunActor({
      env: { OPENCODE_SESSION_ID: 'ses_opencode_1' },
      isInteractiveTty: false,
    }),
  ).toEqual({
    kind: 'agent',
    harness: 'OpenCode',
    model: null,
    address: 'ses_opencode_1',
    title: null,
  });

  /* Inside StitchMux with model enriched through whois while preserving boundary vs environment proof. */
  const muxEnv = {
    STITCHMUX_SESSION: 'session-one',
    STITCHMUX_ADDRESS: 'node-a:session-one',
  };
  expect(
    runInitiatorOf(
      {
        launcher: 'stitchmux',
        id: 'session-one',
        label: 'node-a:session-one',
        project: null,
        agent: null,
        parent: null,
      },
      muxEnv,
    ),
  ).toEqual({ address: 'node-a:session-one', proof: 'boundary' });
  expect(runInitiatorOf(null, muxEnv)).toEqual({
    address: 'node-a:session-one',
    proof: 'environment',
  });
  expect(
    await resolveRunActor({
      env: muxEnv,
      isInteractiveTty: false,
      queryMuxWhois: async () => ({
        harness: 'Codex',
        model: 'model-mux-1',
        address: 'node-a:session-one',
        title: 'Session One',
      }),
    }),
  ).toEqual({
    kind: 'agent',
    harness: 'Codex',
    model: 'model-mux-1',
    address: 'node-a:session-one',
    title: 'Session One',
  });

  /* Bare shell: human on interactive TTY, unknown on non-interactive shell, initiator null. */
  expect(runInitiatorOf(null, { USER: 'operator' })).toBeNull();
  expect(
    await resolveRunActor({ env: { USER: 'operator' }, isInteractiveTty: true }),
  ).toEqual({
    kind: 'human',
    name: 'operator',
  });
  expect(await resolveRunActor({ env: {}, isInteractiveTty: false })).toEqual({
    kind: 'unknown',
  });

  /* Negative control: malformed DEVKIT_ACTOR degrades to null instead of blocking admission. */
  expect(
    await resolveRunActor({
      env: { DEVKIT_ACTOR: '{ malformed' },
      isInteractiveTty: false,
    }),
  ).toBeNull();
});

test('readNodeQueue tolerates additive actor fields and fails closed on corrupt run-actor/v1', async () => {
  const { profileFile, stateRoot } = await node();
  const alive = new Set([process.pid]);
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const held = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'standalone-agent-run',
    actor: {
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-alpha',
      address: 'conv-123',
      title: null,
    },
    ...probe,
  });
  if (held.status !== 'admitted') throw new Error('the free place was refused');
  /* With no task and no initiator, only actor-<id>.json is written (no origin-<id>.json). */
  const files = await readdir(path.join(stateRoot, 'run-places'));
  expect(files).not.toContain(`origin-${held.admissionId}.json`);
  expect(files).toContain(`actor-${held.admissionId}.json`);

  /* Additive field from a newer Actor version remains readable. */
  await writeFile(
    path.join(stateRoot, 'run-places', `actor-${held.admissionId}.json`),
    `${JSON.stringify({
      schema: 'run-actor/v1',
      id: held.admissionId,
      actor: {
        kind: 'agent',
        harness: 'Antigravity',
        model: 'model-alpha',
        address: 'conv-123',
        title: null,
        futureTag: 'additive',
      },
    })}\n`,
  );
  const okQueue = await readNodeQueue({ profileFile, ...probe });
  expect(okQueue.status).toBe('ok');
  if (okQueue.status === 'ok') {
    expect(okQueue.holders[0]?.initiator).toBeNull();
    expect(okQueue.holders[0]?.actor).toMatchObject({
      kind: 'agent',
      harness: 'Antigravity',
      model: 'model-alpha',
      address: 'conv-123',
      title: null,
    });
  }

  /* Corrupt actor sidecar fails closed rather than reporting actor: null. */
  await writeFile(
    path.join(stateRoot, 'run-places', `actor-${held.admissionId}.json`),
    '{ broken-json',
  );
  expect(await readNodeQueue({ profileFile, ...probe })).toMatchObject({
    status: 'unavailable',
    reason: 'registry-unreadable',
  });
  await releaseRun({ stateRoot, admissionId: held.admissionId });
});

test('devkit-run persists actor for non-StitchMux holder and bare-shell waiter and cleans up on exit', async () => {
  const nodeRoot = await tempRoot('run-actor-cli-node-');
  const paths = hostAppsPlatformPaths({ targetRoot: nodeRoot });
  const stateRoot = path.join(nodeRoot, 'queue-state');
  const configDir = path.dirname(paths.profileFile);
  await mkdir(configDir, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await writeFile(
    path.join(configDir, NODE_RUN_QUEUE_POLICY_FILE),
    `${JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1, stateRoot }, null, 2)}\n`,
  );

  const appDataDir = await tempRoot('run-actor-cli-antigravity-');
  const conversationId = 'conv-cli-e2e';
  const transcriptDir = path.join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
  );
  await mkdir(transcriptDir, { recursive: true });
  await writeFile(
    path.join(transcriptDir, 'transcript.jsonl'),
    `${JSON.stringify({ model: 'model-live-e2e' })}\n`,
  );

  const syncDir = await tempRoot('run-actor-cli-sync-');
  const readyFile = path.join(syncDir, 'holder.ready');
  const releaseFile = path.join(syncDir, 'holder.go');

  const holderProc = spawnUnderTest(
    [
      process.execPath,
      RUN_PLACE_CLI,
      '--label',
      'antigravity-e2e-run',
      '--kind',
      'gate',
      '--no-wait',
      '--',
      process.execPath,
      '-e',
      `import { existsSync, writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(readyFile)}, '1'); while (!existsSync(${JSON.stringify(releaseFile)})) await Bun.sleep(20);`,
    ],
    {
      cwd: nodeRoot,
      stdout: 'pipe',
      stderr: 'pipe',
      env: cleanRunEnv({
        [NODE_ROOT_ENVIRONMENT]: nodeRoot,
        ANTIGRAVITY_CONVERSATION_ID: conversationId,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      }),
    },
  );
  let waiterProc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
  try {
    await until(
      async () => {
        const snap = await readNodeQueue({ profileFile: paths.profileFile });
        return (
          snap.status === 'ok' &&
          snap.holders.some((holder) => holder.label === 'antigravity-e2e-run')
        );
      },
      15_000,
      'antigravity holder appears in readNodeQueue',
    );

    waiterProc = spawnUnderTest(
      [
        process.execPath,
        RUN_PLACE_CLI,
        '--label',
        'bare-shell-waiter',
        '--kind',
        'test',
        '--wait',
        '30',
        '--',
        process.execPath,
        '-e',
        'process.exit(0);',
      ],
      {
        cwd: nodeRoot,
        stdout: 'pipe',
        stderr: 'pipe',
        env: cleanRunEnv({
          [NODE_ROOT_ENVIRONMENT]: nodeRoot,
        }),
      },
    );

    await until(
      async () => {
        const snap = await readNodeQueue({ profileFile: paths.profileFile });
        return (
          snap.status === 'ok' &&
          snap.waiters.some((waiter) => waiter.label === 'bare-shell-waiter')
        );
      },
      15_000,
      'bare-shell waiter appears in readNodeQueue',
    );

    const observed = await readNodeQueue({ profileFile: paths.profileFile });
    if (observed.status !== 'ok') throw new Error('expected ok queue snapshot');
    expect(observed.holders).toEqual([
      expect.objectContaining({
        label: 'antigravity-e2e-run',
        kind: 'gate',
        initiator: null,
        actor: {
          kind: 'agent',
          harness: 'Antigravity',
          model: 'model-live-e2e',
          address: conversationId,
          title: null,
        },
      }),
    ]);
    expect(observed.waiters).toEqual([
      expect.objectContaining({
        label: 'bare-shell-waiter',
        kind: 'test',
        initiator: null,
        actor: { kind: 'unknown' },
      }),
    ]);

    await writeFile(releaseFile, 'go');
    const [holderResult, waiterResult] = await Promise.all([
      collectProcess(holderProc),
      collectProcess(waiterProc),
    ]);
    expect(holderResult.exitCode).toBe(0);
    expect(waiterResult.exitCode).toBe(0);

    const remaining = (await readdir(path.join(stateRoot, 'run-places'))).filter(
      (name) => name.startsWith('origin-') || name.startsWith('actor-'),
    );
    expect(remaining).toEqual([]);
  } finally {
    await writeFile(releaseFile, 'go').catch(() => {
      // tolerates: cleanup write may race with temporary root teardown if the holder already exited
    });
    if (waiterProc) await stopProcessGroup(waiterProc);
    await stopProcessGroup(holderProc);
  }
});

test('a session is the initiator by proof of its boundary, else by its own word, else nobody', () => {
  expect(
    runInitiatorOf(
      {
        launcher: 'stitchmux',
        id: 'one',
        label: 'node-a:session-one',
        project: null,
        agent: null,
        parent: null,
      },
      { STITCHMUX_ADDRESS: 'node-a:another' },
    ),
  ).toEqual({ address: 'node-a:session-one', proof: 'boundary' });
  expect(runInitiatorOf(null, { STITCHMUX_ADDRESS: 'node-a:session-two' })).toEqual({
    address: 'node-a:session-two',
    proof: 'environment',
  });
  expect(runInitiatorOf(null, {})).toBeNull();
});

/*
 * Priorities alone starve: while the first project keeps arriving, a run of another never reaches
 * the head of the line. After the aging time its entry takes the highest priority in the file, so
 * every DevKit on the node reads the same head.
 */
test('a run that waited the aging time is no longer passed by a higher priority', async () => {
  const { stateRoot } = await node();
  const alive = new Set([8_001, 8_002, 8_003]);
  const probe = {
    probeOwner: probeWhere((pid) => alive.has(pid)),
    readProcessIdentity: identity,
  };
  const began = Date.parse('2026-01-01T00:00:00Z');
  const at = (seconds: number) => () => new Date(began + seconds * 1_000);
  await enterRunQueue({
    stateRoot,
    label: 'library-gate',
    waitSeconds: 7_200,
    pid: 8_001,
    project: 'library',
    now: at(0),
    ...probe,
  });
  await enterRunQueue({
    stateRoot,
    label: 'product-build',
    waitSeconds: 7_200,
    pid: 8_002,
    project: 'product',
    priority: 50,
    now: at(60),
    ...probe,
  });
  /* Before the aging time the higher priority is first, though it came later. */
  expect(
    (await ageRunWaiters(stateRoot, { ...probe, now: at(120) })).map(
      (waiter) => waiter.label,
    ),
  ).toEqual(['product-build', 'library-gate']);
  await enterRunQueue({
    stateRoot,
    label: 'product-build-next',
    waitSeconds: 7_200,
    pid: 8_003,
    project: 'product',
    priority: 50,
    now: at(RUN_WAITER_AGING_SECONDS),
    ...probe,
  });
  expect(
    (await ageRunWaiters(stateRoot, { ...probe, now: at(RUN_WAITER_AGING_SECONDS) })).map(
      (waiter) => waiter.label,
    ),
  ).toEqual(['library-gate', 'product-build', 'product-build-next']);
  /* The file itself changed, so a reader that knows nothing of aging orders it the same way. */
  expect(
    (await readRunWaiters(stateRoot, probe)).map((waiter) => [
      waiter.label,
      waiter.priority,
    ]),
  ).toEqual([
    ['library-gate', 100],
    ['product-build', 50],
    ['product-build-next', 50],
  ]);
});
