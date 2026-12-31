import { afterEach, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { startReleaseNews } from '../src/node/release/release-news.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import {
  FAILURE_NOTES_CHANGED_FILE,
  writeReleaseFailureNote,
} from '../src/release-history/failure-notes.ts';
import { createReleaseHistoryFollower } from '../src/release-history/follow.ts';
import {
  type NodeReleaseNewsWriter,
  readReleaseNews,
} from '../src/release-history/news-contract.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import { wakeupFixture } from './release-wakeup-fixture.ts';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const tempRoot = temporaryRoots();
const TOPIC = 'release.fixture.lifecycle';

/** A node with one deployment and a publication journal, and the wire its signals go out on. */
async function node() {
  const f = await wakeupFixture(tempRoot);
  await f.register();
  const publicationRoot = path.join(f.root, 'publications');
  const history = path.join(f.root, 'release-history');
  const wire: { broken: boolean; refused: number; sent: NodeReleaseNewsWriter[] } = {
    broken: false,
    refused: 0,
    sent: [],
  };
  const lines: string[] = [];
  const follower = createReleaseHistoryFollower({
    root: history,
    publicationRoot,
    deployments: async () => [
      { identity: f.lifecycle(1).observation, runtimeRoot: f.runtimeRoot },
    ],
  });
  const start = async () => {
    const teller = await startReleaseNews({
      node: 'fixture',
      topic: TOPIC,
      history,
      notify: async (news) => {
        if (wire.broken) {
          wire.refused += 1;
          throw new Error('no agent');
        }
        wire.sent.push(news);
      },
      follow: () => follower.follow(),
      journals: async () => [publicationRoot, f.runtimeRoot],
      indexes: [
        path.join(f.stateRoot, 'index.json'),
        path.join(history, FAILURE_NOTES_CHANGED_FILE),
      ],
      report: (line) => lines.push(line),
      retryMs: 20,
    });
    cleanups.push(teller.close);
    await until(
      async () => await Bun.file(path.join(history, 'news-sent.json')).exists(),
    );
    return teller;
  };
  const publish = async (
    version: string,
    state: 'failed' | 'running' | 'verified',
    invocationId: string = randomUUID(),
    step: readonly [ordinal: number, stage: string] = [1, 'publish'],
  ) => {
    const run: PublicationRunDeclaration = {
      identity: {
        schemaVersion: 1,
        kind: 'publication',
        projectId: 'fixture',
        registry: 'npm',
        packageName: '@example/package',
      },
      invocationId,
      sha: 'a'.repeat(40),
      version,
      plannedStages: ['publish', 'verify'],
    };
    await appendPublicationEvent({
      root: publicationRoot,
      run,
      transition: {
        stage: step[1],
        state,
        transitionOrdinal: step[0],
        occurredAt: new Date().toISOString(),
        durationMs: null,
      },
    });
    return invocationId;
  };
  /** Someone who reads the history once and then lives on the signals. */
  const subscriber = async () => {
    let { mark } = await readNodeReleases({ limit: 1 }, history);
    let heard = wire.sent.length;
    const judged: string[] = [];
    return {
      judged,
      hear: () => {
        const taken = [];
        for (const news of wire.sent.slice(heard)) {
          const reading = readReleaseNews(JSON.stringify(news), mark);
          judged.push(reading.status);
          if (reading.status !== 'new') continue;
          mark = reading.mark;
          taken.push(...reading.releases);
        }
        heard = wire.sent.length;
        return taken;
      },
    };
  };
  return { ...f, history, lines, publish, start, subscriber, wire };
}

test('a publication, a deployment and a refusal are each told once, whole, and nothing is read again', async () => {
  const made = await node();
  await made.start();
  const reader = await made.subscriber();

  const good = await made.publish('1.2.3', 'verified');
  await until(() => made.wire.sent.length === 1);
  expect(reader.hear()).toMatchObject([
    {
      id: good,
      kind: 'publication',
      identity: { projectId: 'fixture' },
      version: '1.2.3',
      outcome: 'verified',
      finishedAt: expect.any(String),
      durationMs: expect.any(Number),
      actor: null,
      summary: null,
    },
  ]);
  const bad = await made.publish('1.2.4', 'failed');
  await until(() => made.wire.sent.length === 2);
  expect(reader.hear()).toMatchObject([{ id: bad, version: '1.2.4', outcome: 'failed' }]);
  await made.append(1);
  await until(() => made.wire.sent.length === 3);
  expect(reader.hear()).toMatchObject([
    { kind: 'deployment', identity: { deploymentId: 'primary' }, outcome: 'running' },
  ]);
  expect(reader.judged).toEqual(['new', 'new', 'new']);
  expect(made.wire.sent.map(({ node: from }) => from)).toEqual([
    'fixture',
    'fixture',
    'fixture',
  ]);
});

test('a release is told when it begins, at each stage and when it ends', async () => {
  const made = await node();
  await made.start();
  const reader = await made.subscriber();
  const id = await made.publish('1.3.0', 'running');
  await until(() => made.wire.sent.length === 1);
  await made.publish('1.3.0', 'running', id, [2, 'verify']);
  await until(() => made.wire.sent.length === 2);
  await made.publish('1.3.0', 'verified', id, [2, 'verify']);
  await until(() => made.wire.sent.length === 3);
  const told = reader.hear();
  expect(told).toMatchObject([
    { id, outcome: 'running', stage: 'publish', finishedAt: null },
    { id, outcome: 'running', stage: 'verify', finishedAt: null },
    { id, outcome: 'verified', stage: 'verify', finishedAt: expect.any(String) },
  ]);
  expect(new Set(told.map(({ startedAt }) => startedAt)).size).toBe(1);
  expect(reader.judged).toEqual(['new', 'new', 'new']);
});

test('a note on a failure is told as soon as it is written, without its release again', async () => {
  const made = await node();
  await made.start();
  const reader = await made.subscriber();
  const release = await made.publish('1.4.0', 'failed');
  await until(() => made.wire.sent.length === 1);
  reader.hear();
  const cause = 'the registry was down';
  const note = await writeReleaseFailureNote(
    { release, cause, action: null, tasks: [], who: null },
    { root: made.history },
  );
  await until(() => made.wire.sent.length === 2);
  expect(made.wire.sent[1]).toMatchObject({ releases: [], failureNotes: [note] });
  reader.hear();
  expect(reader.judged).toEqual(['new', 'new']);
});

test('a release made while the wire was down is told once after it, also by a service started anew', async () => {
  const made = await node();
  const first = await made.start();
  const reader = await made.subscriber();
  made.wire.broken = true;
  const id = await made.publish('2.0.0', 'running');
  await until(() => made.wire.refused >= 2);
  await made.publish('2.0.0', 'verified', id);
  await first.close();
  expect(made.wire.sent).toEqual([]);
  expect(made.lines).toEqual(['release-news-not-told: no agent']);

  made.wire.broken = false;
  await made.start();
  await until(() => made.wire.sent.length > 0);
  expect(reader.hear()).toMatchObject([{ id, version: '2.0.0', outcome: 'verified' }]);
  const next = await made.publish('2.0.1', 'verified');
  await until(() => made.wire.sent.length > 1);
  expect(reader.hear()).toMatchObject([{ id: next }]);
  expect(reader.judged).toEqual(['new', 'new']);
});

test('what was released before the topic began is left to the history', async () => {
  const made = await node();
  await made.publish('1.0.0', 'verified');
  await made.start();
  const id = await made.publish('1.0.1', 'verified');
  await until(() => made.wire.sent.length > 0);
  expect(made.wire.sent.flatMap(({ releases }) => releases.map((one) => one.id))).toEqual(
    [id],
  );
});

test('more than one signal carries is one signal that says to read', async () => {
  const made = await node();
  const teller = await made.start();
  const reader = await made.subscriber();
  await teller.close();
  for (let one = 0; one < 51; one += 1) await made.publish(`3.0.${one}`, 'verified');
  await made.start();
  await until(() => made.wire.sent.length > 0);
  expect(made.wire.sent).toMatchObject([{ releases: [] }]);
  expect(reader.hear()).toEqual([]);
  expect(reader.judged).toEqual(['missed']);
  const page = await readNodeReleases(
    { after: made.wire.sent[0]?.after ?? null, limit: 500 },
    made.history,
  );
  expect(page.total).toBe(51);
  expect(page.mark).toBe(made.wire.sent[0]?.mark ?? null);
});

test('a reader is told what a signal is to the mark it holds', async () => {
  const made = await node();
  await made.start();
  const { mark: before } = await readNodeReleases({ limit: 1 }, made.history);
  await made.publish('4.0.0', 'verified');
  await until(() => made.wire.sent.length === 1);
  await made.publish('4.0.1', 'verified');
  await until(() => made.wire.sent.length === 2);
  const [first, second] = made.wire.sent;
  if (!first || !second) throw new Error('two signals were awaited');
  expect(readReleaseNews(first, before)).toMatchObject({
    status: 'new',
    mark: first.mark,
  });
  /* The first one never came. */
  expect(readReleaseNews(second, before)).toEqual({ status: 'missed' });
  expect(readReleaseNews(second, first.mark)).toMatchObject({ status: 'new' });
  expect(readReleaseNews(first, second.mark)).toEqual({ status: 'known' });
  expect(readReleaseNews(second, second.mark)).toEqual({ status: 'known' });
  expect(readReleaseNews(second, null)).toEqual({ status: 'missed' });
  const other = `rhm1_${Buffer.from(JSON.stringify([randomUUID(), 1])).toString('base64url')}`;
  expect(readReleaseNews(second, other)).toEqual({ status: 'missed' });
  expect(readReleaseNews(second, 'rhm1_!')).toEqual({ status: 'missed' });
  expect(
    readReleaseNews({ schema: 'release-lifecycle-change/v1', cursor: 'c' }, before),
  ).toEqual({ status: 'other' });
  expect(readReleaseNews('not json', before)).toEqual({ status: 'other' });
  /* A field of a later version is no reason to lose the release. */
  expect(readReleaseNews({ ...first, later: true }, before)).toMatchObject({
    status: 'new',
  });
});
