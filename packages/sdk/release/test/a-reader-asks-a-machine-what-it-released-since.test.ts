import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import path from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import { createNodeObservationWireDelivery } from '../src/node/observation/wire-client.ts';
import { readReleaseHistoryPage } from '../src/node/read/node-contract-client.ts';
import {
  createNodeReadOnlyClient,
  type NodeReadOnlyClient,
} from '../src/node/read/read-only-client.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import type {
  NodeReleaseHistoryPage,
  NodeReleaseHistoryReadInput,
  TransferredRelease,
} from '../src/release-history/contract.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import { readReleaseHistory } from '../src/release-history/store.ts';
import { acceptTransferredReleases } from '../src/release-history/transfer.ts';

const tempRoot = temporaryRoots();
const at = (minute: number): string =>
  new Date(Date.UTC(2026, 9, 10, 9, minute)).toISOString();

const release = (
  minute: number,
  more: Partial<TransferredRelease> = {},
): TransferredRelease => ({
  id: crypto.randomUUID(),
  kind: 'publication',
  identity: {
    schemaVersion: 1,
    kind: 'publication',
    projectId: 'kit',
    registry: 'npm',
    packageName: 'kit',
  },
  version: `1.0.${minute}`,
  tag: null,
  sha: 'a'.repeat(40),
  previousSha: null,
  command: null,
  attemptNumber: null,
  outcome: 'verified',
  stage: null,
  reason: null,
  actor: null,
  startedAt: at(minute),
  updatedAt: at(minute),
  finishedAt: at(minute),
  durationMs: 1,
  stages: [],
  availability: null,
  timing: null,
  migrations: null,
  recovery: null,
  commitSubject: null,
  purpose: null,
  contents: [
    { unit: 'kit', version: `1.0.${minute}`, summary: `change ${minute}`, notes: null },
  ],
  workItems: [],
  nodeId: 'node-1',
  ...more,
});
const deployed: Partial<TransferredRelease> = {
  kind: 'deployment',
  identity: {
    schemaVersion: 1,
    projectId: 'shop',
    deploymentId: 'shop-web',
    environment: 'production',
  },
};

const keep = (root: string, records: TransferredRelease[]) =>
  acceptTransferredReleases(
    { records, from: 'the old keeper' },
    { root, ownNames: ['node-1'] },
  );

const never = async (): Promise<never> => {
  throw new Error('this reader answers for the release history only');
};

/** A reader on another machine: every answer comes through the service a node gives to StitchWire. */
async function machine(options: { maxBytes?: number; adds?: object } = {}) {
  const base = await tempRoot('release-history-wire-');
  const root = path.join(base, 'release-history');
  const service = await startResidentNodeReadService({
    socketPath: path.join(base, 'resident.sock'),
    httpSocketPath: path.join(base, 'observation.sock'),
    handlers: {
      snapshot: never,
      failures: never,
      targets: never,
      observations: never,
      plane: never,
      ports: never,
      routes: never,
      databases: never,
      receipt: never,
      log: never,
      nodeReleaseHistory: (question) => readNodeReleases(question, root, options),
    },
  });
  const client: NodeReadOnlyClient = createNodeReadOnlyClient({
    delivery: createNodeObservationWireDelivery({
      target: 'node-1',
      client: {
        stream: () => {
          throw new Error('a page is not a stream');
        },
        invokeService: async (call) => {
          const reply = await fetch(
            `http://node.invalid${NODE_OBSERVATION_INGRESS_PATH}`,
            {
              unix: service.httpSocketPath,
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                v: 1,
                id: crypto.randomUUID(),
                caller: 'phone',
                service: NODE_OBSERVATION_SERVICE,
                revision: NODE_OBSERVATION_REVISION,
                operation: call.operation,
                payload: call.payload,
              }),
            },
          );
          const body = z
            .looseObject({ result: z.looseObject({}).optional() })
            .parse(await reply.json());
          return {
            v: LOCAL_API_VERSION,
            traceId: crypto.randomUUID(),
            outcome: {
              status: 'response',
              delivery: 'received',
              httpStatus: reply.status,
              payload: JSON.stringify(
                body.result && options.adds
                  ? { ...body, result: { ...body.result, ...options.adds } }
                  : body,
              ),
            },
          };
        },
      },
    }),
  });
  return {
    root,
    ask: async (
      question: NodeReleaseHistoryReadInput,
    ): Promise<NodeReleaseHistoryPage> => {
      const answer = await readReleaseHistoryPage(client, question);
      if (answer.status !== 'ok') throw new Error(JSON.stringify(answer));
      return answer.data;
    },
    [Symbol.asyncDispose]: () => service.close(),
  };
}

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

test('a large after page uses the node-change index without a temp B-tree and upgrades format 1', async () => {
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

  const explain = () =>
    readReleaseHistory(node.root, (database) =>
      database
        .query(
          "EXPLAIN QUERY PLAN SELECT number, started, changed, release FROM releases WHERE node = '' AND changed > ? ORDER BY changed LIMIT ?",
        )
        .values(10, 201)
        .map((row) => String(row[3] ?? '')),
    );
  const plan = await explain();
  expect(plan?.join('\n')).toContain('releases_by_node_change');
  expect(plan?.join('\n')).not.toContain('TEMP B-TREE');

  const first = await node.ask({ after: null, limit: 200 });
  expect(first.releases.length).toBe(200);
  expect(first.total).toBe(200);

  /* Simulate an older format-1 database without releases_by_node_change, then verify migration. */
  const db = new Database(path.join(node.root, 'releases.sqlite'));
  try {
    db.run('DROP INDEX releases_by_node_change');
    db.run('PRAGMA user_version = 1');
  } finally {
    db.close();
  }
  await keep(node.root, all.slice(200));
  const upgradedPlan = await explain();
  expect(upgradedPlan?.join('\n')).toContain('releases_by_node_change');
  expect(upgradedPlan?.join('\n')).not.toContain('TEMP B-TREE');
  const tail = await node.ask({ after: first.mark, limit: 200 });
  expect(tail.releases.length).toBe(10);
});
