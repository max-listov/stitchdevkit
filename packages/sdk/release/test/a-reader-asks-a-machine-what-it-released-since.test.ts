import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import path from 'node:path';
import { z } from 'zod';
import type { NodeReleaseHistoryPage } from '../src/release-history/contract.ts';
import { readReleaseHistory, releasesHere } from '../src/release-history/store.ts';
import {
  at,
  deployed,
  keep,
  machine,
  release,
} from './fixtures/release-history-machine.ts';

const versions = (page: NodeReleaseHistoryPage) =>
  page.releases.map(({ version }) => version);

test('publications and deployments of a machine are read a page at a time over StitchWire', async () => {
  await using node = await machine();
  expect(await node.ask({})).toMatchObject({
    total: 0,
    mark: null,
    continued: null,
    completeSince: null,
  });
  await keep(node.root, [release(1), release(2, deployed), release(3), release(4)]);

  const first = await node.ask({ limit: 3 });
  expect(first.total).toBe(4);
  expect(versions(first)).toEqual(['1.0.4', '1.0.3', '1.0.2']);
  const cursor = first.nextCursor ?? undefined;
  const second = await node.ask({ limit: 3, cursor });
  expect(versions(second)).toEqual(['1.0.1']);
  expect(second.nextCursor).toBeNull();
  expect((await node.ask({ kind: 'publication' })).total).toBe(3);

  const [newest] = first.releases;
  expect(newest).toMatchObject({ summary: 'change 4' });
  expect(newest).not.toHaveProperty('contents');
  const full = await node.ask({ id: newest?.id, texts: true });
  expect(full.releases).toMatchObject([{ contents: [{ summary: 'change 4' }] }]);

  for (const question of [
    { cursor, after: null },
    { node: 'node-2', allNodes: true },
    { node: 'node-2', copies: true },
    { allNodes: true, copies: true },
    { cursor: 'anything' },
  ])
    await expect(node.ask(question)).rejects.toBeInstanceOf(z.ZodError);
});

test('a reader that gives its mark back learns of what changed since, and of nothing else', async () => {
  await using node = await machine();
  const running = release(2, { ...deployed, outcome: 'running', finishedAt: null });
  await keep(node.root, [release(5), running, release(3)]);

  const taken: (string | null)[] = [];
  let mark: string | null = null;
  for (let pages = 0; ; pages += 1) {
    const page = await node.ask({ after: mark, limit: 2 });
    mark = page.mark;
    if (page.releases.length === 0) {
      expect(pages).toBe(2);
      break;
    }
    taken.push(...versions(page));
  }
  /* In the order they changed: the oldest release may be the last to be heard of. */
  expect(taken).toEqual(['1.0.5', '1.0.2', '1.0.3']);
  /* The newest page of the list gives the same mark. */
  expect((await node.ask({ limit: 1 })).mark).toBe(mark);

  /* One that had begun before the mark ends after it, and an old one is handed over. */
  await keep(node.root, [{ ...running, outcome: 'verified', finishedAt: at(9) }]);
  await keep(node.root, [release(1), release(3, { nodeId: 'node-gone' })]);
  const since = await node.ask({ after: mark });
  expect(versions(since)).toEqual(['1.0.2', '1.0.1']);
  expect(since).toMatchObject({ total: 2, nextCursor: null, continued: true });
  expect((await node.ask({ after: mark, allNodes: true })).total).toBe(3);
  expect((await node.ask({ after: since.mark })).releases).toEqual([]);
});

test('a mark of another history is said to be one, and has seen nothing of this one', async () => {
  await using one = await machine();
  await using other = await machine();
  await keep(one.root, [release(1), release(2)]);
  await keep(other.root, [release(3)]);
  const { mark } = await one.ask({});
  const answer = await other.ask({ after: mark });
  expect(answer.continued).toBe(false);
  expect(versions(answer)).toEqual(['1.0.3']);
  expect((await other.ask({ after: null })).continued).toBeNull();
  /* A machine that keeps no history yet goes on from no mark either. */
  await using empty = await machine();
  expect(await empty.ask({ after: mark })).toMatchObject({
    releases: [],
    mark: null,
    continued: false,
    completeSince: null,
  });
});

test('a page that weighs too much ends earlier and loses no release', async () => {
  await using node = await machine({ maxBytes: 1_500 });
  const all = Array.from({ length: 7 }, (_, index) => release(index + 1));
  await keep(node.root, all);
  const seen: (string | null)[] = [];
  let cursor: string | undefined;
  do {
    const page = await node.ask({ cursor });
    expect(page.releases.length).toBeLessThan(7);
    seen.push(...versions(page));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  expect(seen).toEqual(all.map(({ version }) => version).toReversed());
});

test('a node that says more than this reader knows is still read over StitchWire', async () => {
  await using node = await machine({ adds: { tide: 'high' } });
  await keep(node.root, [release(1)]);
  expect((await node.ask({})).total).toBe(1);
});

test('a page of the list and of the changes is read off an index, never sorted, also after an upgrade of format 1', async () => {
  await using node = await machine({ maxBytes: 384 * 1024 });
  const bigNote = 'x'.repeat(11_000);
  const all = Array.from({ length: 210 }, (_, index) =>
    release(index + 1, {
      contents: [
        {
          unit: 'kit',
          version: `1.0.${index + 1}`,
          summary: `change ${index + 1}`,
          notes: bigNote,
        },
      ],
    }),
  );
  await keep(node.root, all.slice(0, 200));

  const explain = async () =>
    (
      await readReleaseHistory(node.root, (database) =>
        [
          `node = '' AND changed > 10 ORDER BY changed`,
          `${releasesHere(database)} AND changed > 10 ORDER BY changed`,
          `${releasesHere(database)} ORDER BY started DESC, number DESC`,
        ].flatMap((asked) =>
          database
            .query(
              `EXPLAIN QUERY PLAN SELECT number, started, changed, release FROM releases WHERE ${asked} LIMIT 201`,
            )
            .values()
            .map((row) => String(row[3] ?? '')),
        ),
      )
    )?.join('\n');
  const plan = await explain();
  expect(plan).toContain('releases_by_node_change');
  expect(plan).toContain('releases_here_by_change');
  expect(plan).toContain('releases_here_by_time');
  expect(plan).not.toContain('TEMP B-TREE');

  const first = await node.ask({ after: null, limit: 200 });
  expect(first.releases.length).toBe(200);
  expect(first.total).toBe(200);

  /* An older format-1 database without these indexes, then its upgrade. */
  const db = new Database(path.join(node.root, 'releases.sqlite'));
  try {
    for (const index of ['by_node_change', 'here_by_change', 'here_by_time'])
      db.run(`DROP INDEX releases_${index}`);
    db.run('ALTER TABLE releases DROP COLUMN here');
    db.run('DROP TABLE launched');
    db.run('PRAGMA user_version = 1');
  } finally {
    db.close();
  }
  await keep(node.root, all.slice(200));
  expect(await explain()).toBe(plan);
  const tail = await node.ask({ after: first.mark, limit: 200 });
  expect(tail.releases.length).toBe(10);
});
