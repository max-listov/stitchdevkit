import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  collectProcess,
  requireProcess,
  runProcess,
  spawnUnderTest,
} from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { until } from '../../../test/fixtures/until.ts';
import { accountRunQueueStateRoot } from '../release/src/node/run-queue-policy.ts';
import { createTestOrigin, signedTestRecord } from './fixtures/signed-origin.ts';

const tempRoot = temporaryRoots();
const CLI = path.resolve(import.meta.dir, '../src/consumer-verify-cli.ts');
const RUN_CLI = path.resolve(import.meta.dir, '../release/src/node/run-place-cli.ts');

/** A consumer on a signed release, and the node root of a machine that approved the key that signed it. */
async function machineAndConsumer(command: string) {
  const root = await tempRoot('devkit-verify-gate-');
  const origin = await createTestOrigin({ root: path.join(root, 'origin-root') });
  const nodeRoot = path.join(root, 'node');
  const profile = path.join(nodeRoot, 'etc/stitchdevkit/origin-profile.json');
  const publicKeyPath = path.join(root, 'origin-public.pem');
  await mkdir(path.dirname(profile), { recursive: true });
  await writeFile(publicKeyPath, origin.publicKeyPem);
  await writeFile(
    profile,
    JSON.stringify({
      schema: 'consumer-origin-profile/v1',
      originRoot: origin.originRoot,
      publicKeyPath,
    }),
  );
  const consumer = path.join(root, 'consumer');
  const archive = 'stitchdevkit-1.2.3.tgz';
  await mkdir(path.join(consumer, '.devkit/archives'), { recursive: true });
  await writeFile(path.join(consumer, '.devkit/archives', archive), 'artifact');
  await writeFile(path.join(consumer, '.gitignore'), '.devkit/archives/\n');
  await writeFile(
    path.join(consumer, 'package.json'),
    `${JSON.stringify({ devDependencies: { stitchdevkit: `file:.devkit/archives/${archive}` } })}\n`,
  );
  await writeFile(
    path.join(consumer, '.devkit/gate.json'),
    `${JSON.stringify({ schemaVersion: 1, commands: [command] })}\n`,
  );
  await writeFile(
    path.join(consumer, '.devkit/dependencies.json'),
    `${JSON.stringify({
      schemaVersion: 6,
      release: signedTestRecord(origin, {
        version: '1.2.3',
        archiveName: archive,
        archiveBytes: 'artifact',
      }),
      archive: `.devkit/archives/${archive}`,
      packageFiles: ['package.json'],
    })}\n`,
  );
  await requireProcess(['git', 'init', '-q', '-b', 'main'], consumer);
  await requireProcess(['git', 'config', 'user.email', 't@example.invalid'], consumer);
  await requireProcess(['git', 'config', 'user.name', 'T'], consumer);
  await requireProcess(['git', 'add', '.'], consumer);
  await requireProcess(['git', 'commit', '-qm', 'fixture'], consumer);
  return { consumer, nodeRoot };
}

test('--gate runs the declared gate once and prints the state it leaves, and a failing gate fails the command', async () => {
  const green = await machineAndConsumer('bun -e "process.exit(0)"');
  const ran = await runProcess(['bun', CLI, '--gate', green.consumer], green.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: green.nodeRoot },
  });
  expect(ran.exitCode, ran.stderr).toBe(0);
  const printed = JSON.parse(ran.stdout);
  expect(printed.gates).toBe('executed');
  expect(
    printed.state.dependencies.map((entry: { state: string }) => entry.state),
  ).toEqual(['verified']);
  /* The control: a gate that fails is not a green verification. */
  const red = await machineAndConsumer('bun -e "process.exit(3)"');
  const failed = await runProcess(['bun', CLI, '--gate', red.consumer], red.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: red.nodeRoot },
  });
  expect(failed.exitCode).not.toBe(0);
  /* Without the flag the command only verifies the installed release and runs no gate. */
  const verified = await runProcess(['bun', CLI, green.consumer], green.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: green.nodeRoot },
  });
  expect(verified.exitCode, verified.stderr).toBe(0);
  expect(JSON.parse(verified.stdout).version).toBe('1.2.3');
}, 120_000);

/*
 * The gate's own tests run inside a gate, which names its held run to them, so the path outside a
 * place was never taken: there `--gate` starts itself through `devkit-run`, and on a node
 * without an envelope the copy it started did the same again, without end — the release smoke's
 * consumer hung on it for its whole deadline.
 */
test('outside a run place on a node without an envelope --gate runs the gate once and ends', async () => {
  const counted = await tempRoot('devkit-verify-gate-once-');
  const runs = path.join(counted, 'runs');
  const value = await machineAndConsumer(`echo run >> ${runs}`);
  const ran = await runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
    environmentWith: {
      DEVKIT_NODE_ROOT: value.nodeRoot,
      DEVKIT_NODE_RUN: undefined,
      DEVKIT_GATE_ADMITTED: undefined,
    },
    timeoutMs: 60_000,
  });
  expect(ran.exitCode, ran.stderr).toBe(0);
  expect(JSON.parse(ran.stdout.slice(ran.stdout.indexOf('{'))).gates).toBe('executed');
  expect(await readFile(runs, 'utf8')).toBe('run\n');
}, 120_000);

test('--gate strips inherited Bun inspector variables both through devkit-run admission and direct execution', async () => {
  const workspace = await tempRoot('devkit-verify-gate-inspector-');
  const modes: readonly ('admitted-via-devkit-run' | 'direct')[] = [
    'admitted-via-devkit-run',
    'direct',
  ];
  for (const mode of modes) {
    const preloadLog = path.join(workspace, `preload-${mode}.log`);
    const preload = path.join(workspace, `preload-${mode}.ts`);
    await writeFile(
      preload,
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(preloadLog)}, \`\${process.pid}\\n\`);\n`,
    );
    const injected = {
      KEEP_ME: 'kept',
      BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
      BUN_INSPECT_CONNECT_TO: `unix://${path.join(workspace, `stale-${mode}.sock`)}`,
      BUN_INSPECT_NOTIFY: `unix://${path.join(workspace, `notify-${mode}.sock`)}`,
      BUN_INSPECT_PRELOAD: preload,
    };
    const seen = path.join(workspace, `${mode}.json`);
    const probe = path.join(workspace, `probe-${mode}.ts`);
    await writeFile(
      probe,
      `await Bun.write(${JSON.stringify(seen)}, JSON.stringify({
  inspect: Bun.env.BUN_INSPECT ?? null,
  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,
  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,
  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,
  kept: Bun.env.KEEP_ME ?? null,
}));\n`,
    );
    const value = await machineAndConsumer(`bun ${probe}`);
    const ran = await runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
      environmentWith: {
        DEVKIT_NODE_ROOT: value.nodeRoot,
        DEVKIT_NODE_RUN: undefined,
        DEVKIT_GATE_ADMITTED: mode === 'direct' ? '1' : undefined,
        ...injected,
      },
      timeoutMs: 60_000,
    });
    expect(ran.exitCode, ran.stderr).toBe(0);
    expect(JSON.parse(await readFile(seen, 'utf8'))).toEqual({
      inspect: null,
      connectTo: null,
      notify: null,
      preload: null,
      kept: 'kept',
    });
    /* The outer CLI ran preload once; gateInNodeRunPlace and verifySelf stripped BUN_INSPECT_PRELOAD before spawning children. */
    const preloadPids = (await readFile(preloadLog, 'utf8')).trim().split('\n');
    expect(preloadPids).toHaveLength(1);
  }
}, 120_000);

test('a parallel writer cannot attest bytes outside the checked snapshot', async () => {
  const held = await tempRoot('devkit-gate-drift-');
  const ready = path.join(held, 'ready');
  const release = path.join(held, 'release');
  const gate = path.join(held, 'gate.ts');
  const untilModule = new URL('../../../test/fixtures/until.ts', import.meta.url)
    .pathname;
  await writeFile(
    gate,
    `import { rename } from 'node:fs/promises';
import { until } from ${JSON.stringify(untilModule)};
const checked = await Bun.file('source.ts').text();
const readyTmp = ${JSON.stringify(`${ready}.tmp`)};
await Bun.write(readyTmp, checked);
await rename(readyTmp, ${JSON.stringify(ready)});
await until(() => Bun.file(${JSON.stringify(release)}).exists());
if (checked !== 'old' && checked !== 'new') process.exit(3);
`,
  );
  const value = await machineAndConsumer(`bun ${gate}`);
  await writeFile(path.join(value.consumer, 'source.ts'), 'old');
  const run = () =>
    runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
      environmentWith: { DEVKIT_NODE_ROOT: value.nodeRoot },
    });
  const running = run();
  try {
    await until(() => Bun.file(ready).exists());
    expect(await readFile(ready, 'utf8')).toBe('old');
    await writeFile(path.join(value.consumer, 'source.ts'), 'new');
  } finally {
    await writeFile(release, 'continue');
  }
  const refused = await running;
  expect(refused.exitCode).not.toBe(0);
  expect(refused.stderr).toContain('gate-source-changed-during-run');
  expect(await Bun.file(path.join(value.consumer, '.devkit/gates.json')).exists()).toBe(
    false,
  );
  const checked = await run();
  expect(checked.exitCode, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout).gates).toBe('executed');
  expect(await readFile(ready, 'utf8')).toBe('new');
  const reused = await run();
  expect(reused.exitCode, reused.stderr).toBe(0);
  expect(JSON.parse(reused.stdout).gates).toBe('reused');
});

test('declared generated output can change, while source-rewriting gates require another run', async () => {
  for (const excluded of [true, false]) {
    const value = await machineAndConsumer(
      'test -f generated.txt || echo generated > generated.txt',
    );
    if (excluded)
      await writeFile(
        path.join(value.consumer, '.devkit/gate.json'),
        JSON.stringify({
          schemaVersion: 1,
          commands: ['test -f generated.txt || echo generated > generated.txt'],
          impact: { excludedPaths: ['generated.txt'] },
        }),
      );
    const run = () =>
      runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
        environmentWith: { DEVKIT_NODE_ROOT: value.nodeRoot },
      });
    const first = await run();
    if (excluded) expect(first.exitCode, first.stderr).toBe(0);
    else {
      expect(first.exitCode).not.toBe(0);
      expect(first.stderr).toContain('gate-source-changed-during-run');
    }
    const stable = await run();
    expect(stable.exitCode, stable.stderr).toBe(0);
    expect(JSON.parse(stable.stdout).gates).toBe(excluded ? 'reused' : 'executed');
  }
});

/** The environment of a command that stands outside any run place on `nodeRoot`. */
function outsideAnyPlace(nodeRoot: string): Record<string, string> {
  const outside = new Set([
    'DEVKIT_NODE_RUN',
    'DEVKIT_NODE_RUN_QUEUE',
    'DEVKIT_GATE_ADMITTED',
  ]);
  return {
    ...Object.fromEntries(
      Object.entries(Bun.env).filter(
        (entry): entry is [string, string] =>
          !outside.has(entry[0]) && entry[1] !== undefined,
      ),
    ),
    DEVKIT_NODE_ROOT: nodeRoot,
  };
}

/**
 * The node's one run place, held by a real `devkit-run` under an account queue policy until the
 * test lets it go: the policy grants one place, so whoever asks next stands in the line.
 */
async function holdTheOnlyPlace(nodeRoot: string) {
  /* Where the node reads the account's policy: its passwd home, which is not `$HOME` under a gate account. */
  const state = await accountRunQueueStateRoot({ DEVKIT_NODE_ROOT: nodeRoot });
  if (state === null)
    throw new Error('this account has no passwd entry for a queue policy');
  await mkdir(state, { recursive: true });
  await writeFile(
    path.join(state, 'run-queue-policy.json'),
    JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1 }),
  );
  const hold = await tempRoot('devkit-verify-place-hold-');
  const held = path.join(hold, 'held');
  const release = path.join(hold, 'release');
  const holder = path.join(hold, 'holder.ts');
  const untilModule = new URL('../../../test/fixtures/until.ts', import.meta.url)
    .pathname;
  await writeFile(
    holder,
    `import { until } from ${JSON.stringify(untilModule)};
await Bun.write(${JSON.stringify(held)}, 'held');
await until(() => Bun.file(${JSON.stringify(release)}).exists(), 300_000);
`,
  );
  const child = spawnUnderTest(
    [
      process.execPath,
      RUN_CLI,
      '--label',
      'holder',
      '--kind',
      'test',
      '--',
      process.execPath,
      holder,
    ],
    { cwd: nodeRoot, env: outsideAnyPlace(nodeRoot), stdout: 'pipe', stderr: 'pipe' },
  );
  const ended = collectProcess(child);
  await until(() => Bun.file(held).exists(), 60_000);
  return {
    async letGo() {
      await writeFile(release, 'go');
      const result = await ended;
      expect(result.exitCode, result.stderr).toBe(0);
    },
  };
}

/** `devkit-verify --gate` started outside any place, and whether it ended within `boundMs`. */
async function verifyWithin(consumer: string, nodeRoot: string, boundMs: number) {
  const child = spawnUnderTest([process.execPath, CLI, '--gate', consumer], {
    cwd: consumer,
    env: outsideAnyPlace(nodeRoot),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const result = collectProcess(child);
  const ended = await Promise.race([
    result.then(() => true),
    // sleeps: the bound of a race — a reused gate that stands in the line never ends by itself here.
    Bun.sleep(boundMs).then(() => false),
  ]);
  return { ended, result };
}

/*
 * Reusing a recorded gate run reads the tree and the attestation; it is not a heavy run. It used to
 * stand in the node's line first and decide afterwards, so a project whose last run still held spent
 * minutes waiting for a place it then did not use.
 */
test('a reused gate answers without waiting for a held place, and a changed tree stands in the line', async () => {
  const value = await machineAndConsumer('bun -e "process.exit(0)"');
  await writeFile(path.join(value.consumer, 'source.ts'), 'first');
  const first = await runProcess(['bun', CLI, '--gate', value.consumer], value.consumer, {
    environmentWith: { DEVKIT_NODE_ROOT: value.nodeRoot },
  });
  expect(first.exitCode, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout).gates).toBe('executed');

  const place = await holdTheOnlyPlace(value.nodeRoot);
  let reused: Awaited<ReturnType<typeof verifyWithin>>;
  try {
    reused = await verifyWithin(value.consumer, value.nodeRoot, 30_000);
  } finally {
    await place.letGo();
  }
  const answered = await reused.result;
  expect(reused.ended, answered.stderr).toBe(true);
  expect(answered.exitCode, answered.stderr).toBe(0);
  expect(JSON.parse(answered.stdout).gates).toBe('reused');
  expect(answered.stderr).not.toContain('waiting for a run place');

  /* The control: a changed input is a real run, and a real run waits for the place it needs. */
  await writeFile(path.join(value.consumer, 'source.ts'), 'second');
  const again = await holdTheOnlyPlace(value.nodeRoot);
  let waiting: Awaited<ReturnType<typeof verifyWithin>>;
  try {
    waiting = await verifyWithin(value.consumer, value.nodeRoot, 5_000);
    if (waiting.ended) {
      const early = await waiting.result;
      throw new Error(
        `a changed tree did not stand in the line (exit ${early.exitCode}): ${early.stderr}`,
      );
    }
  } finally {
    await again.letGo();
  }
  const ran = await waiting.result;
  expect(ran.exitCode, ran.stderr).toBe(0);
  expect(JSON.parse(ran.stdout).gates).toBe('executed');
  const why = ran.stderr.indexOf(
    'devkit-verify: the gate runs: gate-impacting source changed',
  );
  expect(why, ran.stderr).toBeGreaterThanOrEqual(0);
  expect(ran.stderr.indexOf('waiting for a run place'), ran.stderr).toBeGreaterThan(why);
}, 180_000);
