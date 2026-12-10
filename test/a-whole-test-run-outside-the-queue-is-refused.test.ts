import { expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runUnprivileged } from './fixtures/as-unprivileged.ts';
import { runProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';
import {
  asksForTheWholeSuite,
  nodeRunQueueState,
  placeRefusal,
  readProcessCmdline,
} from './run-place-required.ts';

const tempRoot = temporaryRoots();

/*
 * A whole `bun test` on a shared node starts only with a run place; a named file or filter is a
 * targeted run. The question is read from the command line, since a preload sees no arguments.
 */
test('the whole suite is what a test command names no file, directory or filter for', () => {
  expect(asksForTheWholeSuite(['bun', 'test', ''])).toBe(true);
  expect(
    asksForTheWholeSuite(['bun', 'test', '--isolate', '--timeout', '5000', '']),
  ).toBe(true);
  expect(
    asksForTheWholeSuite(['bun', 'test', '--preload', './x.ts', '--bail', '1']),
  ).toBe(true);
  expect(asksForTheWholeSuite(['bun', 'test', '--isolate', 'test/a.test.ts', ''])).toBe(
    false,
  );
  expect(asksForTheWholeSuite(['bun', 'test', 'run-scratch'])).toBe(false);
  expect(asksForTheWholeSuite(['bun', 'test', '-t', 'name', 'packages/sdk'])).toBe(false);
  /* A worker of `--parallel` was started by a run that was already asked. */
  expect(
    asksForTheWholeSuite([
      'bun',
      'test',
      '--test-worker',
      '--isolate',
      '--preload',
      './p.ts',
    ]),
  ).toBe(false);
  expect(asksForTheWholeSuite(['bun', 'run', 'x.ts'])).toBe(false);
});

/** A command line the test expects to be read. */
function read(cmdline: readonly string[] | null): readonly string[] {
  if (cmdline === null) throw new Error('the command line was expected to be read');
  return cmdline;
}

test('non-linux hosts recover the real bun test command line via ps without reading /proc', async () => {
  const bareSuite = await readProcessCmdline({
    platform: 'darwin',
    readPsArgs: async () => '/opt/bun/bin/bun test --isolate',
  });
  expect(bareSuite).toEqual(['/opt/bun/bin/bun', 'test', '--isolate']);
  expect(asksForTheWholeSuite(read(bareSuite))).toBe(true);

  const targeted = await readProcessCmdline({
    platform: 'darwin',
    readPsArgs: async () =>
      'bun test --isolate packages/sdk/release/test/macos-signed-bundle.test.ts',
  });
  expect(asksForTheWholeSuite(read(targeted))).toBe(false);

  /* Without `ps` the command line is unknown, not the preload's `process.argv`, which names no `test`. */
  const unknown = await readProcessCmdline({
    platform: 'darwin',
    readPsArgs: async () => null,
  });
  expect(unknown).toBeNull();

  const linuxParsed = await readProcessCmdline({
    platform: 'linux',
    readLinuxCmdline: () => 'bun\0test\0--isolate\0',
  });
  expect(linuxParsed).toEqual(['bun', 'test', '--isolate', '']);
  expect(asksForTheWholeSuite(read(linuxParsed))).toBe(true);

  const liveHost = await readProcessCmdline();
  if (liveHost === null) throw new Error('this host must read its own command line');
  expect(asksForTheWholeSuite(liveHost)).toBe(false);
});

test('an unknown command line on a node with a queue is refused outside a place, and runs inside one', () => {
  expect(
    placeRefusal({ cmdline: null, holdsAPlace: false, nodeQueue: 'present' }),
  ).toStartWith('test-run-command-line-unknown:');
  expect(
    placeRefusal({ cmdline: null, holdsAPlace: true, nodeQueue: 'present' }),
  ).toBeNull();
  expect(
    placeRefusal({ cmdline: null, holdsAPlace: false, nodeQueue: 'absent' }),
  ).toBeNull();
  expect(
    placeRefusal({
      cmdline: ['bun', 'test', ''],
      holdsAPlace: false,
      nodeQueue: 'present',
    }),
  ).toStartWith('test-suite-outside-the-queue:');
  expect(
    placeRefusal({
      cmdline: ['bun', 'test', 'test/a.test.ts'],
      holdsAPlace: false,
      nodeQueue: 'present',
    }),
  ).toBeNull();
});

test('a run policy that cannot be read is an unknown queue, not none, and a whole run is refused by that name', async () => {
  const unreadable = async () => {
    throw new Error('/etc/stitchdevkit/run-envelope.json is not valid JSON');
  };
  expect(await nodeRunQueueState([async () => null, async () => null])).toBe('absent');
  expect(await nodeRunQueueState([unreadable, async () => ({ concurrentRuns: 1 })])).toBe(
    'present',
  );
  const unknown = await nodeRunQueueState([unreadable, async () => null]);
  expect(unknown).toEqual({
    unreadable: '/etc/stitchdevkit/run-envelope.json is not valid JSON',
  });
  expect(
    placeRefusal({
      cmdline: ['bun', 'test', ''],
      holdsAPlace: false,
      nodeQueue: unknown,
    }),
  ).toStartWith(
    "test-run-policy-unreadable: the node's run policy cannot be read (/etc/stitchdevkit/run-envelope.json is not valid JSON)",
  );
  expect(
    placeRefusal({ cmdline: ['bun', 'test', ''], holdsAPlace: true, nodeQueue: unknown }),
  ).toBeNull();
});

test('the preload refuses a whole run on a node whose run policy cannot be read, and runs a named file and a node without one', async () => {
  const root = await tempRoot('preload-policy-');
  const project = path.join(root, 'project');
  const nodeRoot = path.join(root, 'node');
  await mkdir(project, { recursive: true });
  await writeFile(
    path.join(project, 'probe.test.ts'),
    "import { test } from 'bun:test';\ntest('probe', () => {});\n",
  );
  const preload = path.resolve(import.meta.dir, 'scratch-preload.ts');
  const bunTest = (...words: string[]) =>
    runProcess([process.execPath, 'test', '--preload', preload, ...words], project, {
      timeoutMs: 120_000,
      /* Its own environment: a place this run holds must not be inherited by the probe. */
      environment: {
        PATH: Bun.env.PATH ?? '/usr/bin:/bin',
        HOME: root,
        TMPDIR: root,
        DEVKIT_NODE_ROOT: nodeRoot,
      },
    });
  /* A node without a run policy has no queue: the whole run starts. */
  const none = await bunTest();
  expect(none.exitCode, none.stderr).toBe(0);

  const policyDirectory = path.join(nodeRoot, 'etc/stitchdevkit');
  await mkdir(policyDirectory, { recursive: true });
  await writeFile(path.join(policyDirectory, 'run-envelope.json'), '{ not json');
  const whole = await bunTest();
  expect(whole.exitCode).toBe(75);
  expect(whole.stderr).toContain('test-run-policy-unreadable:');
  expect(whole.stderr).toContain(path.join(policyDirectory, 'run-envelope.json'));
  /* A named file is a targeted run: the policy is not read and the run starts as before. */
  const named = await bunTest('probe.test.ts');
  expect(named.exitCode, named.stderr).toBe(0);

  /* The lightweight queue policy is the other half of the question, and a broken one is refused too. */
  await rm(path.join(policyDirectory, 'run-envelope.json'));
  await writeFile(
    path.join(policyDirectory, 'run-queue-policy.json'),
    '{"schema":"node-run-queue/v1","concurrentRuns":"many"}',
  );
  const queue = await bunTest();
  expect(queue.exitCode).toBe(75);
  expect(queue.stderr).toContain('test-run-policy-unreadable:');
  expect(queue.stderr).toContain('run-queue-policy-unreadable');
  expect(queue.stderr).toContain(path.join(policyDirectory, 'run-queue-policy.json'));
});

test('a run policy the account may not read is an unknown queue, and a whole run is refused', async () => {
  /* Root reads past the mode, so the account without root is the one that meets EACCES. */
  const answer = await runUnprivileged(`
    import { chmod, mkdir, writeFile } from 'node:fs/promises';
    import { readNodeRunPolicy } from ${JSON.stringify(path.resolve(import.meta.dir, '../packages/sdk/release/src/node/run-policy.ts'))};
    import { nodeRunQueueState, placeRefusal } from ${JSON.stringify(path.resolve(import.meta.dir, 'run-place-required.ts'))};
    const directory = process.env.TMPDIR + '/policy';
    await mkdir(directory, { recursive: true });
    await writeFile(directory + '/run-envelope.json', '{}');
    await chmod(directory + '/run-envelope.json', 0o000);
    const nodeQueue = await nodeRunQueueState([() => readNodeRunPolicy(directory + '/profile.json')]);
    const refusal = placeRefusal({ cmdline: ['bun', 'test', ''], holdsAPlace: false, nodeQueue });
    console.log(JSON.stringify({ uid: process.getuid(), nodeQueue, refusal }));
  `);
  expect(answer).toMatchObject({
    nodeQueue: { unreadable: expect.stringContaining('EACCES') },
    refusal: expect.stringMatching(/^test-run-policy-unreadable: /u),
  });
  expect(answer).not.toMatchObject({ uid: 0 });
});
