import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { linkPreviousVersions, releaseEntryOf } from '../src/apps/console-releases.ts';
import { ReleaseProgress } from '../src/progress/progress-stream.ts';
import { failedReleaseResult } from '../src/release/result.ts';
import type { NodeReleaseRecord } from '../src/release-history/contract.ts';
import type { MainRelease } from '../src/release-history/copy.ts';
import { readNodeRelease, readNodeReleases } from '../src/release-history/read.ts';
import { settleReleasesWhile } from '../src/release-history/settle.ts';
import { ReleaseInvocationFailure } from '../src/transports/invocation-failure.ts';
import {
  isUnheardRelease,
  keepLaunchedRelease,
  settleLaunchedReleases,
} from '../src/transports/launched-release.ts';
import { LauncherObservationError } from '../src/transports/launcher-observation.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();
const SHA = 'a'.repeat(40);
const ACTOR = { kind: 'human', name: 'Release Owner' } as const;
const { config } = await createLoopbackDeployFixture({
  observed: true,
  lifetime: 'file',
});

const LOST = new ReleaseInvocationFailure(
  'ambiguous',
  new LauncherObservationError('observation-unavailable', null),
);

/** A machine that launches one release, and the word its node answers with. */
async function launch(
  input: {
    mode?: 'direct' | 'actions' | 'local';
    nodeId?: string | null;
    /** A file stands where the history goes, before the first record is written. */
    historyIsAFile?: boolean;
  } = {},
) {
  const root = await tempRoot('launched-release-');
  const history = path.join(root, 'history');
  if (input.historyIsAFile === true) await writeFile(history, 'not a directory');
  const invocationId = randomUUID();
  const progress = new ReleaseProgress(path.join(root, 'stream.ndjson'), invocationId, {
    write: () => {},
  });
  const said: string[] = [];
  const asked: string[] = [];
  const node: { answer: MainRelease | null } = {
    answer:
      input.nodeId === null
        ? null
        : { nodeId: input.nodeId ?? 'server-1', release: null },
  };
  const ask = (question: { invocationId: string }): Promise<MainRelease> => {
    asked.push(question.invocationId);
    return node.answer === null
      ? Promise.reject(new Error('No route to host'))
      : Promise.resolve(node.answer);
  };
  const startedAt = new Date();
  const kept = keepLaunchedRelease({
    config,
    mode: input.mode ?? 'direct',
    command: 'deploy',
    invocationId,
    sha: () => Promise.resolve(SHA),
    actor: ACTOR,
    startedAt,
    progress,
    place: { root: history, ownNames: ['workstation', 'its-older-name'] },
    ask,
    report: (line) => said.push(line),
  });
  return {
    history,
    id: invocationId,
    progress,
    said,
    asked,
    node,
    ask,
    async finish(error: Error | null) {
      progress.dispose();
      const result = failedReleaseResult({
        command: 'deploy',
        sha: SHA,
        transport: 'direct',
        startedAt,
        error: error ?? new Error('gate-failed: the tests are red'),
        invocationId,
        actor: ACTOR,
      });
      await kept.finish(result, error ?? undefined);
    },
    record: async () => (await readNodeRelease(invocationId, history))[0] ?? null,
    settle: (at: Date) => settleLaunchedReleases({ root: history, ask, now: () => at }),
  };
}

const after = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);

/** The main record of a release, as its node tells it. */
async function mainOf(
  release: Awaited<ReturnType<typeof launch>>,
  facts: Partial<NodeReleaseRecord>,
): Promise<MainRelease> {
  const copy = await release.record();
  if (copy === null) throw new Error('there is no copy to answer for');
  const { node: _node, transferred: _transferred, copy: _copy, ...record } = copy;
  return { nodeId: 'server-1', release: { ...record, ...facts } };
}

test('a release onto this very machine, or made by it, has no copy', async () => {
  for (const input of [{ nodeId: 'its-older-name' }, { mode: 'local' as const }]) {
    const release = await launch(input);
    await release.finish(null);
    expect(await release.record()).toBeNull();
    expect(release.said).toEqual([]);
  }
});

test('the copy takes the name, the version and the stages as they come', async () => {
  const release = await launch({ nodeId: null });
  release.progress.record({
    kind: 'release.named',
    tag: 'v1.4.0',
    version: '1.4.0',
    naming: 'tagged',
  });
  release.progress.record({ kind: 'stage.started', stage: 'sync', title: 'sync' });
  release.progress.record({ kind: 'stage.started', stage: 'verify', title: 'verify' });
  release.node.answer = { nodeId: 'server-1', release: null };
  await release.finish(null);
  expect(await release.record()).toMatchObject({
    node: 'server-1',
    version: '1.4.0',
    tag: 'v1.4.0',
    outcome: 'failed',
    reason: 'gate-failed: the tests are red',
    stage: 'verify',
    stages: [
      { name: 'sync', state: 'passed' },
      { name: 'verify', state: 'failed' },
    ],
    copy: { launchedFrom: 'workstation', heardAt: null, lostAt: null },
  });
});

test('where the two records differ the main one is right', async () => {
  const release = await launch();
  release.progress.record({ kind: 'stage.started', stage: 'sync', title: 'sync' });
  await release.finish(LOST);
  expect(await release.record()).toMatchObject({ outcome: 'unknown', reason: null });
  release.node.answer = await mainOf(release, {
    outcome: 'verified',
    stage: 'verify',
    finishedAt: after(1).toISOString(),
    durationMs: 61_000,
    cwd: null,
  });
  expect(await release.settle(after(2))).toMatchObject({ open: 1, settled: 1 });
  expect(await release.record()).toMatchObject({
    outcome: 'verified',
    stage: 'verify',
    durationMs: 61_000,
    cwd: config.projectRoot,
    transferred: { from: 'server-1' },
    copy: { launchedFrom: 'workstation', lostAt: null },
  });
  expect(await release.settle(after(3))).toMatchObject({ open: 0 });
});

test('only a link that broke leaves the end unknown', () => {
  const stopped = new LauncherObservationError('launcher-failed', null);
  expect(isUnheardRelease(LOST)).toBe(true);
  expect(
    isUnheardRelease(new ReleaseInvocationFailure('ambiguous', new Error('ssh'))),
  ).toBe(true);
  expect(isUnheardRelease(new ReleaseInvocationFailure('ambiguous', stopped))).toBe(
    false,
  );
  expect(
    isUnheardRelease(
      new ReleaseInvocationFailure('launcher-not-invoked', new Error('x')),
    ),
  ).toBe(false);
  expect(isUnheardRelease(new Error('gate-failed'))).toBe(false);
});

test('a node is asked again ever more seldom, and a release that never reached it is abandoned', async () => {
  const release = await launch({ nodeId: null });
  await until(async () => (await release.record()) !== null);
  /* The process that launches it lives: the pass leaves the copy to it. */
  expect(await release.settle(after(1))).toMatchObject({ open: 1, settled: 0 });
  expect(release.asked).toHaveLength(1);
  await release.finish(LOST);
  const { length: before } = release.asked;
  await release.settle(after(4));
  await release.settle(after(4.5));
  expect(release.asked).toHaveLength(before + 1);
  await release.settle(after(60));
  await release.settle(after(70));
  expect(release.asked).toHaveLength(before + 2);

  release.node.answer = { nodeId: 'server-1', release: null };
  await release.settle(after(90));
  expect(await release.record()).toMatchObject({
    outcome: 'abandoned',
    reason: expect.stringContaining('before the release reached its node'),
    copy: { lostAt: null },
  });
  expect(await release.settle(after(100))).toMatchObject({ open: 0 });
});

test('a release handed to a hosted run is kept without a way to its node', async () => {
  const release = await launch({ mode: 'actions' });
  await release.finish(null);
  expect(release.asked).toEqual([]);
  expect(await release.record()).toMatchObject({
    outcome: 'failed',
    node: 'loopback-host',
  });
});

test('a history that cannot be written is said once and stops nothing', async () => {
  const release = await launch({ historyIsAFile: true });
  release.progress.record({ kind: 'stage.started', stage: 'sync', title: 'sync' });
  await release.finish(null);
  expect(release.said).toEqual([
    expect.stringContaining('the copy of this release is not kept'),
  ]);
});

test('an earlier version reads the record of an unknown release', async () => {
  const release = await launch();
  await release.finish(LOST);
  const database = new Database(path.join(release.history, 'releases.sqlite'), {
    readonly: true,
  });
  const row = database.query('SELECT outcome, release FROM releases').get();
  database.close();
  expect(row).toEqual({
    outcome: 'unknown',
    release: expect.stringContaining('"outcome":"running"'),
  });
});

test('a console that reads both machines shows a release once, by its main record', async () => {
  const release = await launch();
  await release.finish(null);
  const copied = (await readNodeReleases({ copies: true }, release.history)).releases[0];
  if (copied === undefined) throw new Error('the copy is listed');
  const { copy: _copy, ...main } = copied;
  const copy = releaseEntryOf(copied, 'workstation');
  const own = releaseEntryOf({ ...main, node: null }, 'server-1');
  expect(linkPreviousVersions([copy, own]).map(({ copy: it }) => it)).toEqual([
    undefined,
  ]);
  expect(linkPreviousVersions([own, copy]).map(({ copy: it }) => it)).toEqual([
    undefined,
  ]);
});

test('the pass goes on after one that failed, and stops with its owner', async () => {
  const lifetime = new AbortController();
  const said: string[] = [];
  let passes = 0;
  await new Promise<void>((resolve) => {
    settleReleasesWhile(
      lifetime.signal,
      () => {
        passes += 1;
        if (passes === 2) resolve();
        return passes === 1
          ? Promise.reject(new Error('the history is locked'))
          : Promise.resolve();
      },
      { everyMs: 1, report: (line) => said.push(line) },
    );
  });
  lifetime.abort();
  expect(said).toEqual(['release-history-not-settled: the history is locked']);
});
