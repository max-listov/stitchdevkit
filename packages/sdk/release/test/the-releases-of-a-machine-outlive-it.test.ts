import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import {
  otherHistoryOver,
  takeReleasesNow,
} from '../src/node/release/other-release-histories.ts';
import { runReleaseHistoryCli } from '../src/release-history/cli.ts';
import type { ReleaseLaunch } from '../src/release-history/copy.ts';
import { keepReleaseCopy } from '../src/release-history/launched.ts';
import { readNodeRelease, readNodeReleases } from '../src/release-history/read.ts';
import { readOpenReleaseCopies } from '../src/release-history/store.ts';
import {
  loseReleasesOf,
  type ReadOtherHistory,
  takeReleases,
} from '../src/release-history/take.ts';
import {
  type SignalWire,
  type TakeOnSignalInput,
  takeReleasesOnSignal,
} from '../src/release-history/take-on-signal.ts';
import { acceptTransferredReleases } from '../src/release-history/transfer.ts';
import {
  at,
  deployed,
  keep,
  machine,
  release,
} from './fixtures/release-history-machine.ts';

const tempRoot = temporaryRoots();

/** The machine that stays, and how it reads the one that may go. */
async function keeper(read: ReadOtherHistory) {
  const root = path.join(await tempRoot('release-keeper-'), 'history');
  return {
    root,
    take: () => takeReleases({ root, ownNames: ['keeper'], node: 'node-1', read }),
    list: async () =>
      (await readNodeReleases({ copies: true, limit: 500, texts: true }, root)).releases,
  };
}

test('every release of a machine that is gone is here with its version and what went into it', async () => {
  const made = Array.from({ length: 260 }, (_, index) =>
    release(index + 1, {
      ...(index % 2 === 0 ? deployed : {}),
      purpose: `purpose ${index + 1}`,
      outcome: index % 3 === 0 ? 'failed' : 'verified',
    }),
  );
  const server = await machine({ maxBytes: 32 * 1024 });
  await keep(server.root, made);
  const here = await keeper(otherHistoryOver(server.wire, 'node-1'));
  expect(await here.take()).toEqual({
    node: 'node-1',
    added: 260,
    updated: 0,
    unread: 0,
    kept: 260,
  });
  await server[Symbol.asyncDispose]();
  await expect(here.take()).rejects.toThrow('release-history-not-answered');

  const kept = await here.list();
  expect(kept.map(({ id }) => id).toSorted()).toEqual(
    made.map(({ id }) => id).toSorted(),
  );
  for (const one of made) {
    const { nodeId: _nodeId, ...record } = one;
    expect(kept.find(({ id }) => id === one.id)).toMatchObject({
      ...record,
      node: 'node-1',
      transferred: { from: 'node-1' },
      copy: { launchedFrom: null, lostAt: null },
    });
  }
});

test('only what is new is asked for, and a copy the machine keeps of another one is not its own', async () => {
  await using server = await machine();
  const asked: unknown[] = [];
  const over = otherHistoryOver(server.wire, 'node-1');
  const here = await keeper((question) => {
    asked.push(question.after);
    return over(question);
  });
  const running = release(1, { ...deployed, outcome: 'running', finishedAt: null });
  await keep(server.root, [running]);
  await acceptTransferredReleases(
    { records: [release(2, { nodeId: 'node-2' })], from: 'node-2', asCopies: true },
    { root: server.root, ownNames: ['node-1'] },
  );
  /* Whoever does not ask for copies is answered as before there were any, by list and by change. */
  expect(await server.ask({})).toMatchObject({
    total: 1,
    releases: [{ id: running.id }],
  });
  expect(await server.ask({ after: null })).toMatchObject({
    total: 1,
    releases: [{ id: running.id }],
  });
  expect((await server.ask({ copies: true })).total).toBe(2);
  expect((await server.ask({ allNodes: true })).total).toBe(2);
  expect(await here.take()).toMatchObject({ added: 1, kept: 1 });
  expect(await here.take()).toMatchObject({ added: 0, updated: 0, kept: 1 });
  await keep(server.root, [{ ...running, outcome: 'verified', finishedAt: at(2) }]);
  expect(await here.take()).toMatchObject({ added: 0, updated: 1, kept: 1 });
  expect(await here.list()).toMatchObject([{ id: running.id, outcome: 'verified' }]);
  expect(asked).toEqual([null, expect.any(String), asked[1]]);
});

test('a release that was running when its machine fell silent is unknown until it answers', async () => {
  await using server = await machine();
  const here = await keeper(otherHistoryOver(server.wire, 'node-1'));
  const running = release(1, { ...deployed, outcome: 'running', finishedAt: null });
  await keep(server.root, [running, release(2)]);
  await here.take();
  await loseReleasesOf(here.root, 'node-1');
  const outcomes = async () => (await here.list()).map(({ outcome }) => outcome);
  expect(await outcomes()).toEqual(['verified', 'unknown']);
  /* Nothing changed there: the release is asked for by its number and still runs. */
  await here.take();
  expect(await outcomes()).toEqual(['verified', 'running']);
});

test('a release launched here takes the word of its machine and is asked for no more', async () => {
  await using server = await machine();
  const here = await keeper(otherHistoryOver(server.wire, 'node-1'));
  const made = release(1, { ...deployed, version: '2.0.0' });
  const { nodeId: _nodeId, ...record } = made;
  const way: ReleaseLaunch = { sshHost: 'node-1', launcher: null, askedAt: null };
  await keepReleaseCopy(
    here.root,
    {
      ...record,
      version: null,
      outcome: 'unknown',
      cwd: '/srv/shop',
      node: 'an-ssh-alias',
      transferred: null,
      copy: { launchedFrom: 'keeper', heardAt: null, lostAt: at(1) },
    },
    way,
  );
  expect(await readOpenReleaseCopies(here.root)).toHaveLength(1);
  await keep(server.root, [made]);
  expect(await here.take()).toMatchObject({ added: 0, updated: 1, kept: 1 });
  expect(await readOpenReleaseCopies(here.root)).toEqual([]);
  expect(await readNodeRelease(made.id, here.root)).toMatchObject([
    {
      version: '2.0.0',
      outcome: 'verified',
      cwd: '/srv/shop',
      node: 'node-1',
      copy: { launchedFrom: 'keeper', lostAt: null },
    },
  ]);
});

test('a release this version cannot read is left and asked for again, and the others are taken', async () => {
  await using server = await machine();
  const over = otherHistoryOver(server.wire, 'node-1');
  let later = true;
  const strange = release(1);
  const here = await keeper(async (question) => {
    const page = await over(question);
    return {
      ...page,
      releases: page.releases.map((one) =>
        later && one.id === strange.id ? { ...one, startedAt: 'a new form' } : one,
      ),
    };
  });
  await keep(server.root, [strange, release(2)]);
  expect(await here.take()).toMatchObject({ added: 1, unread: 1, kept: 1 });
  later = false;
  expect(await here.take()).toMatchObject({ added: 1, unread: 0, kept: 2 });
});

type Item =
  ReturnType<SignalWire['subscribe']> extends AsyncIterable<infer One> ? One : never;

/** A wire whose topic the test speaks on, and what the watch did with it. */
function signals() {
  const feeds: { topic: string; say: (item: Item) => void; end: () => void }[] = [];
  const log: string[] = [];
  const connect = async (): Promise<SignalWire> => ({
    close: () => void log.push('closed'),
    subscribe: ({ topic }, { signal: until }) => {
      const stream = new TransformStream<Item, Item>(undefined, { highWaterMark: 16 });
      const writer = stream.writable.getWriter();
      // tolerates: a feed the test ended is ended again by the end of the watch.
      const end = () => void writer.close().catch(() => {});
      until.addEventListener('abort', end, { once: true });
      feeds.push({ topic, say: (item) => void writer.write(item), end });
      return stream.readable;
    },
  });
  return { connect, feeds, log };
}
const ready: Item = { kind: 'subscription', frame: { subscriptionState: 'ready' } };
const signal: Item = { kind: 'event' };

test('a signal is a reading, a broken wire is said once and mended, and the setting is followed', async () => {
  const lifetime = new AbortController();
  const settings = path.join(await tempRoot('release-keeper-'), 'settings.json');
  const { connect, feeds, log } = signals();
  let nodes: Record<string, string> = { 'node-1': 'release.node-1.lifecycle' };
  let broken = false;
  const taken: string[] = [];
  const input: TakeOnSignalInput<SignalWire> = {
    nodes: () => nodes,
    connect: () => (broken ? Promise.reject(new Error('no agent')) : connect()),
    take: async (node) => taken.push(node),
    lost: async (node) => void log.push(`lost ${node}`),
    report: (line) => log.push(line),
    settingFiles: [settings],
    retryMs: 5,
  };
  takeReleasesOnSignal(lifetime.signal, input);
  await until(() => feeds.length === 1);
  expect(taken).toEqual([]);
  feeds[0]?.say(ready);
  await until(() => taken.length === 1);
  feeds[0]?.say(signal);
  await until(() => taken.length === 2);

  broken = true;
  feeds[0]?.end();
  await until(() => log.filter((line) => line === 'lost node-1').length >= 3);
  const said = log.filter((line) => line.startsWith('release-history-not-taken'));
  expect(said).toEqual([
    'release-history-not-taken: node-1: release.node-1.lifecycle: the subscription ended',
    'release-history-not-taken: node-1: no agent',
  ]);
  broken = false;
  await until(() => feeds.length === 2);
  feeds[1]?.say(ready);
  await until(() => log.includes('release-history-taken-again: node-1'));
  expect(taken).toHaveLength(3);

  nodes = { 'node-2': 'release.node-2.lifecycle' };
  await writeFile(settings, 'changed');
  await until(() => feeds.length === 3);
  expect(feeds[2]?.topic).toBe('release.node-2.lifecycle');
  feeds[2]?.say(ready);
  await until(() => taken.includes('node-2'));
  lifetime.abort();
  await until(() => log.filter((line) => line === 'closed').length === 3);
});

test('one machine that does not answer does not stop the others, and none named is said', async () => {
  await using server = await machine();
  await keep(server.root, [release(1)]);
  const place = {
    root: path.join(await tempRoot('release-keeper-'), 'history'),
    ownNames: ['keeper'],
  };
  let closed = 0;
  const taken = await takeReleasesNow({
    nodes: ['node-2', 'node-1'],
    place,
    connect: async () => ({
      stream: server.wire.stream,
      invokeService: (call, options) =>
        call.to === 'node-2'
          ? Promise.reject(new Error('the machine is switched off'))
          : server.wire.invokeService(call, options),
      close: () => {
        closed += 1;
      },
    }),
  });
  expect(taken.nodes).toMatchObject([
    { node: 'node-2', why: expect.stringContaining('release-history-not-answered') },
    { node: 'node-1', added: 1, kept: 1 },
  ]);
  expect(closed).toBe(1);

  const said: string[] = [];
  const code = await runReleaseHistoryCli({
    args: ['take'],
    place,
    write: (line) => said.push(line),
  });
  expect(code).toBe(0);
  expect(said).toEqual([expect.stringContaining('devkit settings take-releases-from')]);
});

test('a history of format 3 that was never read from another machine is taken into', async () => {
  await using server = await machine();
  await keep(server.root, [release(1)]);
  const here = await keeper(otherHistoryOver(server.wire, 'node-1'));
  await here.take();
  const database = new Database(path.join(here.root, 'releases.sqlite'));
  database.run('DROP INDEX releases_here_by_change');
  database.run('DROP INDEX releases_here_by_time');
  database.run('ALTER TABLE releases DROP COLUMN here');
  for (const table of ['launched', 'taken', 'releases'])
    database.run(table === 'releases' ? 'DELETE FROM releases' : `DROP TABLE ${table}`);
  database.run('PRAGMA user_version = 3');
  database.close();
  expect(await here.take()).toMatchObject({ added: 1, kept: 1 });
});
