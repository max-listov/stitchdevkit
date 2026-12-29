import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import {
  runProcess,
  spawnUnderTest,
  stopProcessGroup,
} from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_NEEDS_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../src/node-run-environment.ts';
import { NODE_ROOT_ENVIRONMENT } from '../../src/node-target-root.ts';
import { RUN_PROGRESS_ENVIRONMENT } from '../../src/run-progress-contract.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { runHistoryCli } from '../src/node/run-history-cli.ts';
import { readNodeRunHistory } from '../src/run/run-history.ts';
import type { FileOpeners } from '../src/run/shared-file-openers.ts';
import { darwinFileUse, type FileUse } from '../src/run/shared-file-use.ts';
import { watchUndeclaredResources } from '../src/run/undeclared-resources.ts';
import { stageRunQueue, writeNodeSettings } from './fixtures/node-settings.ts';

/*
 * A run that uses a shared resource and did not say `--needs` holds its place while it waits, and the
 * wait looks like work. The run is told so by name, with the wait that was seen and never a guessed one.
 */

const tempRoot = temporaryRoots();
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');
const LOCKS = { screen: '/locks/screen', camera: '/locks/camera' };
const UNUSED: FileUse = { used: false, waiting: false };
const USED: FileUse = { used: true, waiting: false };
const WAITS: FileUse = { used: true, waiting: true };

/** Answers the looks at the screen with `steps`, a second apart, and says what the watch then says. */
async function watched(steps: readonly FileUse[], declared: readonly string[] = []) {
  let looks = 0;
  const reports: string[] = [];
  const watch = await watchUndeclaredResources({
    resourceLocks: LOCKS,
    needs: declared,
    report: (line) => reports.push(line),
    deps: {
      look: async (file) => {
        if (file !== LOCKS.screen) return UNUSED;
        looks += 1;
        return steps[looks - 1] ?? UNUSED;
      },
      now: () => looks * 1_000,
      everyMs: 1,
    },
  });
  if (watch === null) throw new Error('expected a watch');
  if (!declared.includes('screen')) await until(() => looks > steps.length, 5_000);
  watch.stop();
  expect(reports).toEqual([]);
  return { looks, seen: watch.read() };
}

test('the wait of a run is the time between the looks that saw it waiting', async () => {
  expect((await watched([UNUSED, WAITS, WAITS, WAITS, USED])).seen).toEqual([
    { resource: 'screen', waitedMs: 2_000 },
  ]);
});

test('a run that was not seen waiting is named without a time, not with a zero', async () => {
  expect((await watched([UNUSED, USED, USED])).seen).toEqual([
    { resource: 'screen', waitedMs: null },
  ]);
});

test('a resource the run did not use, or declared, is not said of it', async () => {
  expect((await watched([UNUSED, UNUSED])).seen).toEqual([]);
  expect(await watched([USED, WAITS, WAITS], ['screen'])).toEqual({ looks: 0, seen: [] });
});

test('a node that names no shared resource is not watched', async () => {
  const report = () => {};
  for (const resourceLocks of [{}, undefined])
    expect(
      await watchUndeclaredResources({ resourceLocks, needs: [], report }),
    ).toBeNull();
});

test('a watch that cannot look any more says so once and keeps what it saw', async () => {
  const reports: string[] = [];
  let looks = 0;
  const watch = await watchUndeclaredResources({
    resourceLocks: { screen: LOCKS.screen },
    needs: [],
    report: (line) => reports.push(line),
    deps: {
      look: async () => {
        looks += 1;
        if (looks > 1) throw new Error('no answer');
        return USED;
      },
      now: () => looks,
      everyMs: 1,
    },
  });
  await until(() => reports.length > 0, 5_000);
  expect(reports).toEqual([
    '→ the shared resources of the run are not watched further: no answer',
  ]);
  expect(watch?.read()).toEqual([{ resource: 'screen', waitedMs: null }]);
  expect(looks).toBe(2);
});

/** A machine where process 1 is the run and 10 its child; `open` is who has the file at each look. */
async function looksOfMac(open: readonly (readonly number[])[], everyMs = 10_000) {
  let at = 0;
  let everyoneAsked = 0;
  const openers: FileOpeners = {
    among: (pids) => pids.filter((pid) => open[at]?.includes(pid)),
    everyone: () => {
      everyoneAsked += 1;
      return [1, 10, 98, 99];
    },
    below: () => [10],
  };
  const look = darwinFileUse(openers, {
    root: 1,
    now: () => at * everyMs,
    identify: async () => ({ device: 1, inode: 2n }),
  });
  const seen: FileUse[] = [];
  for (; at < open.length; at += 1) seen.push(await look('/locks/screen'));
  return { seen, everyoneAsked };
}

test('where nobody says who holds a lock, the run waits for those who came before it', async () => {
  expect((await looksOfMac([[99], [99, 10], [99, 10, 98], [10, 98], [10]])).seen).toEqual(
    [UNUSED, WAITS, WAITS, USED, USED],
  );
  /* Who comes after the run waits for it, and is not counted against it. */
  expect((await looksOfMac([[], [10], [10, 99], [10, 99]])).seen).toEqual([
    UNUSED,
    USED,
    USED,
    USED,
  ]);
  /* The next use is a new one: who came in between is before it. */
  expect((await looksOfMac([[], [10], [99], [99, 10]])).seen).toEqual([
    UNUSED,
    USED,
    UNUSED,
    WAITS,
  ]);
});

test('the whole machine is asked once in ten seconds, not at each look', async () => {
  const looks = Array.from({ length: 21 }, () => []);
  expect((await looksOfMac(looks, 1_000)).everyoneAsked).toBe(3);
});

/* `flock` of util-linux waits in the kernel, as the programs with a lock of their own do. */
testRequiring(missingFrom(needs.linux(), needs.command('flock')))(
  'a run that waits for a lock in its place is named with the wait, and a declared one is not',
  async () => {
    const nodeRoot = await tempRoot('devkit-undeclared-');
    const lock = path.join(nodeRoot, 'screen.lock');
    const held = path.join(nodeRoot, 'held');
    const queue = await stageRunQueue(nodeRoot, 2);
    const { profileFile } = hostAppsPlatformPaths({ targetRoot: nodeRoot });
    await writeNodeSettings(path.dirname(profileFile), {
      'resource-locks': { screen: lock },
    });
    const run = (label: string, options: string[], command: string[]) =>
      runProcess(
        [
          process.execPath,
          ...['--no-env-file', RUN_PLACE_CLI, '--label', label, '--project', 'example'],
          ...['--kind', 'test', ...options, '--', ...command],
        ],
        nodeRoot,
        {
          environmentWith: {
            [NODE_ROOT_ENVIRONMENT]: nodeRoot,
            [NODE_RUN_ENVIRONMENT]: undefined,
            [NODE_RUN_QUEUE_ENVIRONMENT]: undefined,
            [NODE_RUN_NEEDS_ENVIRONMENT]: undefined,
            [RUN_PROGRESS_ENVIRONMENT]: undefined,
          },
        },
      );
    /* The holder goes only when the file goes, so the run waits as long as this test wants. */
    const holder = spawnUnderTest(
      [
        'flock',
        lock,
        'sh',
        '-c',
        `touch "${held}"; while [ -e "${held}" ]; do sleep 0.1; done`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    try {
      await until(() => existsSync(held), 15_000);
      const started = path.join(nodeRoot, 'started');
      const waits = run(
        'hides',
        [],
        ['sh', '-c', `touch "${started}"; flock "${lock}" true`],
      );
      await until(() => existsSync(started), 30_000);
      // sleeps: the wait itself, long enough for three looks a second apart to see it.
      await Bun.sleep(3_500);
      await Bun.file(held).delete();
      const { exitCode, stderr } = await waits;
      expect({ exitCode, stderr }).toEqual({
        exitCode: 0,
        stderr: expect.stringMatching(
          /used "screen" without --needs screen: waited for it at least \d\.\d s while holding its place/u,
        ),
      });
    } finally {
      await stopProcessGroup(holder);
    }
    const declares = await run(
      'declares',
      ['--needs', 'screen'],
      ['flock', lock, 'sleep', '2'],
    );
    expect(declares.exitCode).toBe(0);
    expect(declares.stderr).not.toContain('--needs');
    const elsewhere = await run('elsewhere', [], ['true']);
    expect(elsewhere.exitCode).toBe(0);

    const progressRoot = path.join(queue, 'run-progress');
    const histories = await readNodeRunHistory({ progressRoot, project: 'example' });
    const seen = Object.fromEntries(
      histories.map(({ label, runs }) => [label, runs[0]?.undeclaredResources]),
    );
    expect(seen).toEqual({
      hides: [{ resource: 'screen', waitedMs: expect.any(Number) }],
      declares: [],
      elsewhere: [],
    });
    expect(seen.hides?.[0]?.waitedMs).toBeGreaterThan(900);

    const lines: string[] = [];
    await runHistoryCli(['--label', 'hides', '--project', 'example'], {
      write: (line) => lines.push(line),
      writeError: (line) => lines.push(line),
      progressRoot,
    });
    expect(lines.join('\n')).toMatch(/^ended +in line +time /mu);
    expect(lines.join('\n')).toContain('used "screen" without --needs screen: waited');
  },
);
