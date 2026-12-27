import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readNodeRunProgress } from 'stitchdevkit/release/run-observation';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import type { Actor } from '../../src/actor.ts';
import { openRunProgress } from '../../src/run-progress.ts';
import { TerminalCommandSignal } from '../../src/terminal-command.ts';
import { withNodeRunPlace } from '../src/node/run-place.ts';
import { runNodePlaceCli } from '../src/node/run-place-cli.ts';

const tempRoot = temporaryRoots();

const ACTOR: Actor = {
  kind: 'agent',
  harness: 'AgentRuntime',
  model: 'Model Alpha',
  address: 'dev:session/01',
  title: null,
};

async function read(progressRoot: string, now?: Date) {
  const snapshot = await readNodeRunProgress({
    progressRoot,
    ...(now ? { now: () => now } : {}),
  });
  if (snapshot.status !== 'ok') throw new Error(snapshot.detail);
  return snapshot;
}

/** `devkit run --observe-only` with its registry and its progress beside it in one folder. */
async function observed(root: string, ...command: string[]): Promise<number> {
  return await runNodePlaceCli(
    [
      ...['--label', 'failure-probe', '--kind', 'quality', '--project', 'probe'],
      ...['--observe-only', '--', ...command],
    ],
    { namedRunDirectory: path.join(root, 'named-runs') },
  );
}

describe('a run that declared no plan', () => {
  test('is told when it failed, for as long as a planned one, and never when it passed', async () => {
    const root = await tempRoot('run-failure-');
    const progressRoot = path.join(root, 'run-progress');
    expect(await observed(root, 'sh', '-c', 'exit 0')).toBe(0);
    expect(await read(progressRoot)).toMatchObject({ runs: [], unplannedFailures: [] });

    expect(await observed(root, 'sh', '-c', 'exit 3')).toBe(3);
    const { runs, unplannedFailures } = await read(progressRoot);
    expect(runs).toEqual([]);
    expect(unplannedFailures).toHaveLength(1);
    expect(unplannedFailures[0]).toMatchObject({
      label: 'failure-probe',
      kind: 'quality',
      project: 'probe',
      cwd: process.cwd(),
      status: 'failed',
      finishedAt: expect.any(String),
    });
    expect(await read(progressRoot, new Date(Date.now() + 16 * 60_000))).toMatchObject({
      unplannedFailures: [],
    });
  });

  test('ended by its operator with Ctrl-C did not fail', async () => {
    const root = await tempRoot('run-failure-');
    expect(await observed(root, 'sh', '-c', 'exit 130')).toBe(130);
    expect(await read(path.join(root, 'run-progress'))).toMatchObject({
      unplannedFailures: [],
    });
  });
});

describe('a run that holds a place', () => {
  const inPlace = async (
    progressRoot: string,
    granted: () => Promise<number>,
    who: { label?: string; actor?: Actor } = {},
  ) => {
    const admissionId = randomUUID();
    const outcome = await withNodeRunPlace({
      label: who.label ?? 'suite',
      kind: 'test',
      report: () => {},
      failed: (exitCode) => exitCode !== 0,
      inside: granted,
      unmanaged: granted,
      granted,
      deps: {
        held: () => null,
        interrupts: { on: () => {}, off: () => {} },
        disk: null,
        ambientEnvironment: {},
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          admissionId,
          progressRoot,
          progressVisibility: 'private',
          project: 'probe',
          actor: who.actor ?? ACTOR,
          release: async () => {},
        }),
      },
      // tolerates: the outcome of the run is not the subject; what its observers read is.
    }).catch(() => null);
    return { admissionId, outcome };
  };

  test('is told by its admission and who started it, an error of its command included', async () => {
    const progressRoot = path.join(await tempRoot('run-failure-'), 'run-progress');
    const failed = await inPlace(progressRoot, async () => 1);
    expect(failed.outcome).toEqual({ status: 'done', value: 1 });
    const broken = await inPlace(
      progressRoot,
      async () => {
        throw new Error('spawn ENOENT');
      },
      { label: 'build' },
    );
    await inPlace(progressRoot, async () => {
      throw new TerminalCommandSignal('SIGTERM');
    });
    const { unplannedFailures } = await read(progressRoot);
    expect(unplannedFailures.map(({ id, actor }) => [id, actor]).sort()).toEqual(
      [
        [failed.admissionId, ACTOR],
        [broken.admissionId, ACTOR],
      ].sort(),
    );
    /* A DevKit that does not know the records passes over them: the folder it reads has no new name. */
    expect((await readdir(progressRoot)).filter((name) => !name.startsWith('.'))).toEqual(
      ['history'],
    );
  });

  test('replaces the failure it repeats, and nobody else forgets it', async () => {
    const progressRoot = path.join(await tempRoot('run-failure-'), 'run-progress');
    const told = async () =>
      (await read(progressRoot)).unplannedFailures.map(({ id }) => id);
    const other: Actor = { ...ACTOR, address: 'dev:session/02' };
    const first = await inPlace(progressRoot, async () => 1);
    await inPlace(progressRoot, async () => 0, { actor: other });
    await inPlace(progressRoot, async () => 0, { label: 'build' });
    await inPlace(progressRoot, async () => 130);
    expect(await told()).toEqual([first.admissionId]);

    /* The same session on another model is the same author. */
    const second = await inPlace(progressRoot, async () => 1, {
      actor: { ...ACTOR, model: 'Model Beta' },
    });
    expect(await told()).toEqual([second.admissionId]);

    /* A run that was already going when the other failed is not a repeat of it. */
    const beside = await inPlace(progressRoot, async () => {
      /* Records hold milliseconds: the failure must end in a later one than this run began in. */
      const begun = Date.now();
      await until(() => Date.now() > begun, 1_000, 'the next millisecond');
      const failed = await inPlace(progressRoot, async () => 1);
      expect(await told()).toEqual([failed.admissionId]);
      return 0;
    });
    expect(beside.outcome).toEqual({ status: 'done', value: 0 });
    expect(await told()).toHaveLength(1);

    await inPlace(progressRoot, async () => 0);
    expect(await told()).toEqual([]);
  });

  test('and declared a plan is told by its plan alone', async () => {
    const progressRoot = path.join(await tempRoot('run-failure-'), 'run-progress');
    const id = randomUUID();
    const outcome = await withNodeRunPlace({
      label: 'gate',
      report: () => {},
      failed: (exitCode) => exitCode !== 0,
      inside: async () => 0,
      unmanaged: async () => 0,
      granted: async ({ environment }) => {
        if (environment === 'ambient')
          throw new Error('the run was given no environment');
        const progress = await openRunProgress({
          kind: 'gate',
          label: 'gate',
          steps: [{ name: 'lint', wave: 1 }],
          environment: environment.declared,
          actor: ACTOR,
        });
        await progress.finish('failed', 'lint');
        return 1;
      },
      deps: {
        held: () => null,
        interrupts: { on: () => {}, off: () => {} },
        disk: null,
        ambientEnvironment: {},
        take: async () => ({
          status: 'granted',
          held: null,
          wrapper: [],
          memoryMb: null,
          admissionId: id,
          progressRoot,
          progressVisibility: 'private',
          release: async () => {},
        }),
      },
    });
    expect(outcome).toEqual({ status: 'done', value: 1 });
    expect(await read(progressRoot)).toMatchObject({
      runs: [{ id, status: 'failed', failedStep: 'lint' }],
      unplannedFailures: [],
    });
  });
});

test('a failure record that cannot be read is not an absent failure', async () => {
  const progressRoot = await tempRoot('run-failure-');
  await mkdir(path.join(progressRoot, '.failures'));
  await writeFile(path.join(progressRoot, '.failures', `${randomUUID()}.json`), '{}');
  expect(await readNodeRunProgress({ progressRoot })).toMatchObject({
    status: 'unavailable',
    reason: 'record-invalid',
  });
});
