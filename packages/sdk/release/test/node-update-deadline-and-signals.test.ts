import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { collectProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { runDevkitCli } from '../src/devkit-cli.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeStateLockTimeoutError, withNodeStateLock } from '../src/node/state-lock.ts';
import {
  NodeUpdateResultSchema,
  nodeUpdateExitCode,
} from '../src/node/update/contract.ts';
import { NODE_UPDATE_FAILURES_DIRECTORY } from '../src/node/update/failure-records.ts';
import { NodeSurfaceUpdateSchema } from '../src/node/update/surface-update.ts';
import { runNodeUpdate } from '../src/node/update/update.ts';
import { configured, verified } from './fixtures/node-update-node.ts';

test('an apply whose await never resolves fails with operation-timeout, writes records and releases node-update.lock', async () => {
  const node = await configured();
  let enteredApply = false;
  let lockHeldWhileHung = false;
  const result = await runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: node.targetRoot,
    homeDirectory: node.root,
    euid: 0,
    deadlineMs: 2_500,
    abortGraceMs: 100,
    previousWriters: { processTable: async () => [] },
    apply: async (input) => {
      enteredApply = true;
      input.onStage?.('compile', 'started');
      /* Positive control: prove node-update.lock is actively held before the timeout fires. */
      try {
        await withNodeStateLock(
          { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
          async () => 'unreachable',
        );
      } catch (error) {
        lockHeldWhileHung = error instanceof NodeStateLockTimeoutError;
      }
      return new Promise(() => {});
    },
  });
  expect(enteredApply).toBe(true);
  expect(lockHeldWhileHung).toBe(true);
  expect(result).toMatchObject({
    status: 'failed',
    stage: 'compile',
    detail: 'node-update-operation-timeout',
    selfVerification: 'not-run',
  });
  expect(nodeUpdateExitCode(result)).toBe(1);

  /* Terminal receipt and failure log both record the timeout. */
  const receipt = NodeUpdateResultSchema.parse(
    JSON.parse(await readFile(path.join(node.stateRoot, 'node-update.json'), 'utf8')),
  );
  expect(receipt.detail).toBe('node-update-operation-timeout');
  const failureFiles = await readdir(
    path.join(node.stateRoot, NODE_UPDATE_FAILURES_DIRECTORY),
  );
  expect(failureFiles.length).toBeGreaterThanOrEqual(1);
  const failureBody = await readFile(
    path.join(node.stateRoot, NODE_UPDATE_FAILURES_DIRECTORY, failureFiles[0] ?? ''),
    'utf8',
  );
  expect(failureBody).toContain('operation-timeout');

  /* The lock is free immediately after the timed-out run returns. */
  const lockFree = await withNodeStateLock(
    { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
    async () => true,
  );
  expect(lockFree).toBe(true);

  /* Negative control: a normal run within its deadline still succeeds cleanly. */
  const normalNode = await configured();
  const normal = await runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: normalNode.targetRoot,
    homeDirectory: normalNode.root,
    euid: 0,
    deadlineMs: 15_000,
    verify: verified,
    apply: async (input) => {
      input.onStage?.('install', 'started');
      await mkdir(path.join(normalNode.libraryRoot, input.version), { recursive: true });
      await rm(path.join(normalNode.libraryRoot, 'current'));
      await symlink(
        path.join(normalNode.libraryRoot, input.version),
        path.join(normalNode.libraryRoot, 'current'),
      );
      input.onStage?.('install', 'completed');
      return { ok: true, detail: 'fixture installed' };
    },
  });
  expect(normal).toMatchObject({
    status: 'updated',
    observedVersion: '2.0.0',
    selfVerification: 'verified',
  });
}, 15_000);

test('operation-timeout in check self-verification reports failed (not unavailable or cancelled)', async () => {
  const node = await configured('2.0.0');
  let enteredVerify = false;
  const result = await runNodeUpdate({
    request: { mode: 'check' },
    platform: 'linux',
    targetRoot: node.targetRoot,
    homeDirectory: node.root,
    deadlineMs: 2_500,
    abortGraceMs: 100,
    verify: async () => {
      enteredVerify = true;
      return new Promise(() => {});
    },
  });
  expect(enteredVerify).toBe(true);
  expect(result).toMatchObject({
    status: 'failed',
    stage: 'self-verification',
    detail: 'node-update-operation-timeout',
    selfVerification: 'failed',
  });
}, 15_000);

test('real SIGTERM during an unresolved await exits 130, releases node-update.lock and removes scratch', async () => {
  const node = await configured();
  const marker = path.join(node.root, 'hung-scratch.txt');
  const driver = path.join(node.root, 'hung-driver.ts');
  const cancellationPath = path.resolve(
    import.meta.dir,
    '../src/node/update/cancellation.ts',
  );
  const flushStreamsPath = path.resolve(
    import.meta.dir,
    '../src/node/commands/flush-streams.ts',
  );
  const contractPath = path.resolve(import.meta.dir, '../src/node/update/contract.ts');
  const updatePath = path.resolve(import.meta.dir, '../src/node/update/update.ts');
  await writeFile(
    driver,
    [
      "import { writeFile } from 'node:fs/promises';",
      `import { flushNodeProcessStreams } from ${JSON.stringify(flushStreamsPath)};`,
      `import { nodeUpdateCancellation } from ${JSON.stringify(cancellationPath)};`,
      `import { nodeUpdateExitCode } from ${JSON.stringify(contractPath)};`,
      `import { runNodeUpdate } from ${JSON.stringify(updatePath)};`,
      'const cancellation = nodeUpdateCancellation();',
      'try {',
      '  const result = await runNodeUpdate({',
      "    request: { mode: 'apply' },",
      "    platform: 'linux',",
      `    targetRoot: ${JSON.stringify(node.targetRoot)},`,
      `    homeDirectory: ${JSON.stringify(node.root)},`,
      '    euid: 0,',
      '    signal: cancellation.signal,',
      '    abortGraceMs: 150,',
      '    apply: async (input) => {',
      "      input.onStage?.('compile', 'started');",
      `      await writeFile(${JSON.stringify(marker)}, input.scratchRoot);`,
      '      return new Promise(() => {});',
      '    },',
      '  });',
      "  process.stdout.write(JSON.stringify(result) + '\\n');",
      '  const code = nodeUpdateExitCode(result);',
      '  await flushNodeProcessStreams();',
      '  process.exit(code);',
      '} finally {',
      '  cancellation.dispose();',
      '}',
    ].join('\n'),
  );
  const child = spawnUnderTest([process.execPath, driver], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 15_000,
  });
  const collected = collectProcess(child);
  const scratchRoot = await untilRead(
    () =>
      readFile(marker, 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null;
        throw error;
      }),
    (value) => value !== null && value.length > 0,
    8_000,
    'child entered hung apply and recorded its scratch root',
  );
  if (scratchRoot === null) throw new Error('Expected child to record scratch root');

  /* Positive control: while hung, the child actually holds node-update.lock with its own pid in the trace. */
  let contention: unknown;
  try {
    await withNodeStateLock(
      { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
      async () => 'unreachable',
    );
  } catch (error) {
    contention = error;
  }
  expect(contention).toBeInstanceOf(NodeStateLockTimeoutError);
  if (!(contention instanceof NodeStateLockTimeoutError))
    throw new Error('Expected NodeStateLockTimeoutError');
  expect(contention.holder?.pid).toBe(child.pid);

  child.kill('SIGTERM');
  const { exitCode, stdout, stderr } = await collected;
  expect(exitCode).toBe(130);
  expect(stderr).toBe('');
  const parsed = NodeUpdateResultSchema.parse(JSON.parse(stdout.trim()));
  expect(parsed).toMatchObject({
    status: 'cancelled',
    mode: 'apply',
    stage: 'compile',
  });

  /* Lock released and pre-install scratch directory removed. */
  expect(
    await withNodeStateLock(
      { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
      async () => 'free',
    ),
  ).toBe('free');
  await expect(stat(scratchRoot)).rejects.toMatchObject({ code: 'ENOENT' });
}, 20_000);

test('SIGTERM during current self-verification (no install started) returns cancelled', async () => {
  const node = await configured('2.0.0');
  const controller = new AbortController();
  let enteredVerify!: () => void;
  const verifyEntered = new Promise<void>((resolve) => {
    enteredVerify = resolve;
  });
  const pending = runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: node.targetRoot,
    homeDirectory: node.root,
    euid: 0,
    signal: controller.signal,
    abortGraceMs: 100,
    verify: async ({ signal }) => {
      enteredVerify();
      return new Promise((_, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  await verifyEntered;
  controller.abort(new Error('operator cancelled node update'));
  const result = await pending;
  expect(result).toMatchObject({
    status: 'cancelled',
    mode: 'apply',
    stage: 'self-verification',
    selfVerification: 'not-run',
  });
  expect(nodeUpdateExitCode(result)).toBe(130);
});

test('abort during active install does not abandon before the installer settles within deadline', async () => {
  const node = await configured();
  const controller = new AbortController();
  let finishInstall!: () => void;
  let installStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    installStarted = resolve;
  });
  const pending = runNodeUpdate({
    request: { mode: 'apply' },
    platform: 'linux',
    targetRoot: node.targetRoot,
    homeDirectory: node.root,
    euid: 0,
    signal: controller.signal,
    abortGraceMs: 50,
    deadlineMs: 10_000,
    verify: verified,
    apply: async (input) => {
      input.onStage?.('install', 'started');
      installStarted();
      await new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      await mkdir(path.join(node.libraryRoot, input.version), { recursive: true });
      await rm(path.join(node.libraryRoot, 'current'));
      await symlink(
        path.join(node.libraryRoot, input.version),
        path.join(node.libraryRoot, 'current'),
      );
      input.onStage?.('install', 'completed');
      return { ok: true, detail: 'installer finished atomically' };
    },
  });
  await started;
  controller.abort(new Error('operator cancelled node update'));
  /* Wait longer than abortGraceMs (50 ms) to prove active install is not abandoned by caller abort. */
  // sleeps: verifies the 50 ms pre-install grace timer did not abandon an in-flight install.
  await Bun.sleep(150);
  /* The lock must still be held while the installer is mid-switch. */
  await expect(
    withNodeStateLock(
      { stateRoot: node.stateRoot, name: 'node-update', waitMs: 0 },
      async () => 'unreachable',
    ),
  ).rejects.toBeInstanceOf(NodeStateLockTimeoutError);
  finishInstall();
  const result = await pending;
  expect(result).toMatchObject({
    status: 'updated',
    observedVersion: '2.0.0',
    selfVerification: 'verified',
  });
});

test('node-surface-update CLI maps node-update busy to unavailable without throwing ZodError', async () => {
  const node = await configured();
  const paths = hostAppsPlatformPaths({ targetRoot: node.targetRoot });
  let release!: () => void;
  let acquired!: () => void;
  const entered = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  const holding = withNodeStateLock(
    { stateRoot: paths.stateRoot, name: 'node-update' },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        acquired();
      }),
  );
  await entered;
  try {
    const child = spawnUnderTest(
      [
        process.execPath,
        path.resolve(import.meta.dir, '../src/node/update/surface-update-cli.ts'),
      ],
      {
        env: { ...Bun.env, DEVKIT_NODE_ROOT: node.targetRoot },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 20_000,
      },
    );
    const { exitCode, stdout, stderr } = await collectProcess(child);
    expect(exitCode).toBe(4);
    expect(stderr).toBe('');
    const parsed = NodeSurfaceUpdateSchema.parse(JSON.parse(stdout.trim()));
    expect(parsed).toMatchObject({
      status: 'unavailable',
      detail: 'node-update-busy',
    });
  } finally {
    release();
    await holding;
  }
}, 25_000);

test('devkit update human output renders busy status and lock holder metadata', async () => {
  let stdout = '';
  const exitCode = await runDevkitCli({
    args: ['update'],
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    update: async () =>
      NodeUpdateResultSchema.parse({
        schema: 'node-update/v1',
        operationId: crypto.randomUUID(),
        status: 'busy',
        mode: 'apply',
        fromVersion: '1.0.0',
        target: null,
        available: null,
        observedVersion: '1.0.0',
        selfVerification: 'not-run',
        proof: null,
        detail: 'node-update-busy',
        stage: 'preflight',
        checkedAt: '2026-01-01T00:00:00.000Z',
        elapsedMs: 10,
        transferredBytes: 0,
        busyHolder: { pid: 4242, acquiredAt: '2026-01-01T00:00:00.000Z' },
      }),
  });
  expect(exitCode).toBe(4);
  expect(stdout).toContain('The node is busy with another update');
  expect(stdout).toContain(
    'Lock last taken by: pid 4242 · since 2026-01-01T00:00:00.000Z',
  );
});

test('a second SIGTERM re-raises the OS signal after the first becomes cooperative abort', async () => {
  const node = await configured();
  const readyMarker = path.join(node.root, 'double-term-ready.txt');
  const firstMarker = path.join(node.root, 'double-term-first.txt');
  const driver = path.join(node.root, 'double-term-driver.ts');
  const cancellationPath = path.resolve(
    import.meta.dir,
    '../src/node/update/cancellation.ts',
  );
  await writeFile(
    driver,
    [
      "import { writeFileSync } from 'node:fs';",
      `import { nodeUpdateCancellation } from ${JSON.stringify(cancellationPath)};`,
      'const cancellation = nodeUpdateCancellation();',
      'cancellation.signal.addEventListener("abort", () => {',
      `  writeFileSync(${JSON.stringify(firstMarker)}, "aborted");`,
      '}, { once: true });',
      `writeFileSync(${JSON.stringify(readyMarker)}, "ready");`,
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  );
  const child = spawnUnderTest([process.execPath, driver], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 10_000,
  });
  const collected = collectProcess(child);
  await untilRead(
    () =>
      readFile(readyMarker, 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null;
        throw error;
      }),
    (value) => value === 'ready',
    5_000,
    'double-term driver armed cancellation handlers',
  );
  child.kill('SIGTERM');
  await untilRead(
    () =>
      readFile(firstMarker, 'utf8').catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
          return null;
        throw error;
      }),
    (value) => value === 'aborted',
    5_000,
    'first SIGTERM converted to cooperative abort',
  );
  child.kill('SIGTERM');
  await collected;
  expect(child.signalCode).toBe('SIGTERM');
}, 15_000);
