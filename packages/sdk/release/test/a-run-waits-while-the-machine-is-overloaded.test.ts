import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { machineState } from '../src/node/machine-overload.ts';
import { renderNodeQueue } from '../src/node/run-queue-cli.ts';
import {
  type NodeQueueSnapshot,
  NodeQueueSnapshotSchema,
} from '../src/run/node-queue.ts';
import {
  measureSwappedOut,
  measureUsedSwap,
  swappedOutFromVmStat,
  swappedOutFromVmstat,
  usedFromMeminfo,
  usedFromSwapUsage,
} from '../src/system/used-swap.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';

/*
 * The places count runs, and a simulator or a virtual machine is one run whatever it starts. Three of them
 * by the rules of the queue brought a machine of eighteen processors to a load of 573 and 6.4 GB of swap.
 */

const tempRoot = temporaryRoots();
const RUN_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const QUEUE_CLI = path.resolve(import.meta.dir, '../src/node/run-queue-cli.ts');
const GIB = 1_024 ** 3;

const load = (load1: number) => () => ({ load1, cpus: 18 });
const swap = (gib: number) => async () => gib * GIB;
/** A machine that wrote so many pages to swap between two looks. */
const writes = (pages: number) => {
  let written = 1_000_000;
  return async () => {
    written += pages;
    return written;
  };
};
const unreadable = async (): Promise<number> => {
  throw new Error('no answer in 5 s');
};

test('the load of a minute is asked for each processor', async () => {
  const at = (load1: number, limit = 4) =>
    machineState({ load: limit, swap: 0 }, { load: load(load1) });
  expect(await at(71.9)).toBeNull();
  expect(await at(72)).toEqual({
    status: 'overloaded',
    detail:
      'the machine is overloaded: load average 72.0, and 72 is the most for its 18 processors (the setting load-limit)',
  });
  expect(await at(680, 0)).toBeNull();
});

test('used swap is asked by its own limit, and both are named when both are over', async () => {
  const at = (gib: number, limit: number, load1 = 1) =>
    machineState(
      { load: 4, swap: limit },
      {
        load: load(load1),
        usedSwap: gib < 0 ? unreadable : swap(gib),
        swappedOut: writes(5_000),
      },
    );
  expect(await at(4.9, 5)).toBeNull();
  expect(await at(6.4, 5)).toMatchObject({
    status: 'overloaded',
    detail: expect.stringContaining(
      '6.4 GiB of swap used and more is being written, and 5 is the most (the setting swap-limit)',
    ),
  });
  expect((await at(6.4, 5, 573))?.detail).toMatch(/load average 573\.0.*; 6\.4 GiB/);
  /* Without a limit it is not even asked. */
  expect(await at(-1, 0)).toBeNull();
});

test('swap that nobody writes to holds no run back, however much of it is used', async () => {
  const at = (swappedOut: () => Promise<number>) =>
    machineState(
      { load: 4, swap: 5 },
      { load: load(1), usedSwap: swap(6.4), swappedOut },
    );
  /* Pages of programs that sleep stay there for hours; a few written now and then are no shortage. */
  expect(await at(writes(0))).toBeNull();
  expect(await at(writes(20))).toBeNull();
  expect((await at(writes(5_000)))?.status).toBe('overloaded');
  expect((await at(unreadable))?.status).toBe('unmeasured');
  /* A run that waits compares with its last look and does not sleep under the lock. */
  let looks = 0;
  const watched = async () => {
    looks += 1;
    return 0;
  };
  await at(watched);
  expect(looks).toBe(2);
  // sleeps: the least time between two looks that can be compared.
  await Bun.sleep(1_050);
  await at(watched);
  expect(looks).toBe(3);
});

test('what could not be measured is said, and is neither an overload nor a zero', async () => {
  const at = (load1: number) =>
    machineState({ load: 4, swap: 5 }, { load: load(load1), usedSwap: unreadable });
  expect(await at(1)).toEqual({
    status: 'unmeasured',
    detail:
      'the swap of this machine could not be measured, so it holds no run back: Error: no answer in 5 s',
  });
  expect((await at(573))?.status).toBe('overloaded');
});

test('used swap is read as each system says it', async () => {
  const mac = 'total = 7168.00M  used = 6553.50M  free = 614.50M  (encrypted)\n';
  const linux =
    'MemTotal: 1 kB\nSwapTotal:      16777212 kB\nSwapFree:       11434028 kB\n';
  expect(usedFromSwapUsage(mac)).toBe(6_553.5 * 1_024 * 1_024);
  expect(usedFromMeminfo(linux)).toBe((16_777_212 - 11_434_028) * 1_024);
  expect(usedFromSwapUsage('')).toBeNull();
  expect(usedFromMeminfo('SwapTotal: 5 kB\n')).toBeNull();
  const read = async () => 'nonsense';
  for (const platform of ['darwin', 'linux'] as const)
    await expect(measureUsedSwap({ platform, read })).rejects.toThrow(
      'swap-measurement-unreadable',
    );
  expect(await measureUsedSwap()).toBeGreaterThanOrEqual(0);
  expect(swappedOutFromVmStat('Swapins:  5512.\nSwapouts:      90213.\n')).toBe(90_213);
  expect(swappedOutFromVmstat('pswpin 7\npswpout 42\n')).toBe(42);
  for (const platform of ['darwin', 'linux'] as const)
    await expect(measureSwappedOut({ platform, read })).rejects.toThrow(
      'swap-measurement-unreadable',
    );
  expect(await measureSwappedOut()).toBeGreaterThanOrEqual(0);
});

test('a run waits with the reason, the queue shows it, and it starts when the limit is lifted', async () => {
  const nodeRoot = await tempRoot('devkit-overloaded-node-');
  await stageRunQueue(nodeRoot, 2);
  const settings = path.dirname(
    hostAppsPlatformPaths({ targetRoot: nodeRoot }).profileFile,
  );
  const env = Object.fromEntries(
    Object.entries({
      ...Bun.env,
      [NODE_ROOT_ENVIRONMENT]: nodeRoot,
      [NODE_RUN_ENVIRONMENT]: undefined,
      [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
      [RUN_PROGRESS_ENVIRONMENT]: undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const bun = process.execPath;
  const command = (label: string, script: string) => [
    ...['--no-env-file', RUN_CLI, '--label', label, '--kind', 'test'],
    ...['--project', 'app-alpha', '--memory-mb', '1', '--needs', label, '--wait', '120'],
    ...['--', bun, '-e', script],
  ];
  const queue = async () => {
    const said = await runProcess(
      [bun, '--no-env-file', QUEUE_CLI, 'show', '--json'],
      nodeRoot,
      { environment: env },
    );
    const read = NodeQueueSnapshotSchema.parse(JSON.parse(said.stdout));
    if (read.status !== 'ok') throw new Error(said.stdout);
    return read;
  };
  const works = spawnUnderTest(
    [bun, ...command('phone', 'setInterval(() => {}, 1_000)')],
    {
      cwd: nodeRoot,
      env,
      stdout: 'ignore',
      stderr: 'ignore',
    },
  );
  try {
    await until(async () => (await queue()).holders.length === 1, 45_000);
    /* Nobody waits, so nothing is said of the machine. */
    await writeNodeSettings(settings, { 'load-limit': 0.000_01 });
    expect((await queue()).machine).toBeUndefined();
    const waits = runProcess([bun, ...command('screen', '')], nodeRoot, {
      environment: env,
    });
    await until(async () => (await queue()).waiters.length === 1, 45_000);
    const read = await queue();
    expect(read.machine?.status).toBe('overloaded');
    expect(read.machine?.detail).toContain('(the setting load-limit)');
    expect(renderNodeQueue(read)[2]).toEndWith(
      '(the setting load-limit). No run starts beside another one until that is over',
    );
    expect(read.waiters[0]?.expectedWaitMs).toBeNull();
    /* The run that works is left alone. */
    expect(read.holders.map(({ label }) => label)).toEqual(['phone']);
    expect(works.exitCode).toBeNull();
    await writeNodeSettings(settings, { 'load-limit': 0 });
    const ended = await waits;
    expect(ended.exitCode, ended.stderr).toBe(0);
    expect(ended.stderr).toContain(
      'run-admission-machine-busy: the machine is overloaded: load average',
    );
    expect((await queue()).holders.map(({ label }) => label)).toEqual(['phone']);
  } finally {
    works.kill('SIGTERM');
    await works.exited;
  }
});

test('the queue says what of the machine could not be measured', () => {
  const read: NodeQueueSnapshot = {
    status: 'ok',
    observedAt: '2026-01-01T00:00:00.000Z',
    concurrentRuns: 2,
    shortPlaces: 1,
    holders: [],
    waiters: [],
    raises: [],
    machine: { status: 'unmeasured', detail: 'the swap could not be measured' },
  };
  expect(renderNodeQueue(NodeQueueSnapshotSchema.parse(read))).toEqual([
    'run places: 0 of 2 held',
    '  the swap could not be measured',
  ]);
});
