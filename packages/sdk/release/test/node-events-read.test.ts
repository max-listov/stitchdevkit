import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { appendFailureEvent } from '../src/host-apps/failure-journal.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import {
  createNodeEventJournal,
  nodeEventsDirectory,
} from '../src/node/events/journal.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import {
  followNodeEvents,
  readNodeEvents,
  readNodeSnapshot,
} from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import {
  createResidentNodeReadProcessor,
  MAX_WAITING_READ_REQUESTS,
} from '../src/node/resident/node-read-processor.ts';
import { createReleaseHistoryFollower } from '../src/release-history/follow.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import {
  makeLifecycleEvent,
  makeObservationIdentity,
  writeObservationCatalog,
} from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();
const SAMPLE_SHA = 'a'.repeat(40);
const DIGEST_A = '1'.repeat(64);
const NOW_ISO = '2026-12-09T10:00:00.000Z';

describe('node-events-read journal, indexer, retention, epoch, restart and waiter pool', () => {
  test('indexes failure journal into app.failed with ref and release observation into release.transition, surviving restarts', async () => {
    const root = await tempRoot('devkit-node-events-idx-');
    const stateRoot = path.join(root, 'apps');
    const obsStateRoot = path.join(root, 'node-release-observation');
    const runtimeRoot = path.join(root, 'srv', 'shop');
    const catalogFile = path.join(stateRoot, 'catalog.json');
    await mkdir(stateRoot, { recursive: true });
    await mkdir(runtimeRoot, { recursive: true });

    const identity = makeObservationIdentity('shop');
    await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);
    await appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, 1));
    await appendFailureEvent({
      stateRoot,
      event: {
        schema: 'host-app-failure-event/v1',
        eventId: DIGEST_A,
        identity: { ...identity, targetId: 'api' },
        releaseSha: SAMPLE_SHA,
        catalogRevision: 1,
        catalogRevisionSha256: DIGEST_A,
        unitBindingSha256: DIGEST_A,
        invocationId: 'f'.repeat(32),
        kind: 'oom-kill',
        occurredAt: NOW_ISO,
        serviceResult: 'oom-kill',
        exitCode: 'killed',
        exitStatus: '9',
      },
    });

    const exporter = createNodeReleaseObservationExporter({
      catalogFile,
      stateRoot: obsStateRoot,
    });
    const historyRoot = path.join(root, 'release-history');
    const journal1 = createNodeEventJournal({ stateRoot });
    const indexer1 = createNodeEventIndexer({
      journal: journal1,
      stateRoot,
      runSource: null,
      publicationRoot: path.join(stateRoot, 'publications'),
      readObservations: (req) => exporter.reconcileAndRead(req),
      /* The history follows in the same pass, from the sources that pass found. */
      followReleases: createReleaseHistoryFollower({
        root: historyRoot,
        deployments: async () =>
          Object.values((await exporter.readIndexState()).state.checkpoints),
      }).follow,
    });

    const indexedCount = await indexer1.syncNow();
    expect(indexedCount).toBe(2);
    expect((await readNodeReleases({}, historyRoot)).total).toBe(1);

    const page1 = await journal1.read({ after: null, limit: 10 });
    expect(page1.status).toBe('events');
    expect(page1.events).toHaveLength(2);
    const appFailed = page1.events.find((e) => e.kind === 'app.failed');
    const releaseTransition = page1.events.find((e) => e.kind === 'release.transition');
    expect(appFailed?.section).toBe('apps');
    expect(appFailed?.ref?.operation).toBe('host-app-failure-read');
    expect(releaseTransition?.section).toBe('releases');
    expect(releaseTransition?.ref?.operation).toBe('node-release-observation-read');

    /* Simulate service restart: new journal + new indexer on same stateRoot lose 0 events and duplicate 0 events. */
    const journal2 = createNodeEventJournal({ stateRoot });
    const indexer2 = createNodeEventIndexer({
      journal: journal2,
      stateRoot,
      runSource: null,
      publicationRoot: path.join(stateRoot, 'publications'),
      readObservations: (req) => exporter.reconcileAndRead(req),
    });
    expect(await indexer2.syncNow()).toBe(0);
    const afterRestart = await journal2.read({ after: page1.nextCursor, limit: 10 });
    expect(afterRestart.status).toBe('idle');
    expect(afterRestart.head).toBe(page1.head);

    /* Append a second release event after restart and verify incremental indexing from persisted watermark. */
    await appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, 2));
    expect(await indexer2.syncNow()).toBe(1);
    const nextPage = await journal2.read({ after: page1.nextCursor, limit: 10 });
    expect(nextPage.status).toBe('events');
    expect(nextPage.events).toHaveLength(1);
    expect(nextPage.events[0]?.kind).toBe('release.transition');

    /* A release that failed is told by its own kind, so nobody has to read each one to find it. */
    const failed = makeLifecycleEvent(identity, 3);
    await appendObservationEvent(runtimeRoot, {
      ...failed,
      payload: { ...failed.payload, state: 'failed' },
    });
    expect(await indexer2.syncNow()).toBe(1);
    const lastPage = await journal2.read({ after: nextPage.nextCursor, limit: 10 });
    expect(lastPage.events.map(({ kind }) => kind)).toEqual(['release.failed']);
  });

  test('reports retention, epoch-changed and journal-corrupt gaps cleanly', async () => {
    const root = await tempRoot('devkit-node-events-gaps-');
    const stateRoot = path.join(root, 'apps');
    const journal = createNodeEventJournal({
      stateRoot,
      segmentMaxBytes: 300,
      retentionMaxBytes: 700,
    });

    const first = await journal.append({
      occurredAt: NOW_ISO,
      section: 'apps',
      kind: 'app.started',
      subject: { kind: 'app', id: 'shop/primary/production:api' },
      sectionRevision: null,
      data: { payload: 'x'.repeat(200) },
    });
    for (let index = 0; index < 8; index += 1) {
      await journal.append({
        occurredAt: NOW_ISO,
        section: 'apps',
        kind: 'app.restarted',
        subject: { kind: 'app', id: 'shop/primary/production:api' },
        sectionRevision: null,
        data: { index, payload: 'y'.repeat(200) },
      });
    }

    /* Old cursor pruned by byte retention yields gap: retention. */
    const retentionPage = await journal.read({ after: first.cursor, limit: 10 });
    expect(retentionPage.status).toBe('gap');
    expect(retentionPage.gap?.reason).toBe('retention');

    /* Corrupting a segment yields gap: journal-corrupt. */
    const dir = nodeEventsDirectory(stateRoot);
    const segs = (await readdir(dir)).filter((n) => n.startsWith('seg-')).sort();
    const targetSeg = segs.at(-1);
    if (!targetSeg) throw new Error('expected segment');
    await writeFile(path.join(dir, targetSeg), '{corrupt json line\n');
    const corruptPage = await journal.read({ after: null, limit: 10 });
    expect(corruptPage.status).toBe('gap');
    expect(corruptPage.gap?.reason).toBe('journal-corrupt');

    /* Wiping and reinitializing the journal directory produces a new epoch -> gap: epoch-changed. */
    await rm(dir, { recursive: true, force: true });
    const freshJournal = createNodeEventJournal({ stateRoot });
    await freshJournal.append({
      occurredAt: NOW_ISO,
      section: 'node',
      kind: 'node.capabilities',
      subject: { kind: 'node', id: 'node-alpha' },
      sectionRevision: null,
      data: {},
    });
    const epochGap = await freshJournal.read({ after: first.cursor, limit: 10 });
    expect(epochGap.status).toBe('gap');
    expect(epochGap.gap?.reason).toBe('epoch-changed');
  });

  test('dedicated waiter pool clamps 5th long-poller to waitMs=0 and never blocks node-snapshot-read', async () => {
    const root = await tempRoot('devkit-node-events-waiters-');
    const stateRoot = path.join(root, 'apps');
    const journal = createNodeEventJournal({ stateRoot });
    const baseline = await journal.append({
      occurredAt: NOW_ISO,
      section: 'node',
      kind: 'node.capabilities',
      subject: { kind: 'node', id: 'node-alpha' },
      sectionRevision: null,
      data: {},
    });

    const seenWaitMs: number[] = [];
    const handlers: ResidentNodeReadHandlers = {
      snapshot: async () => ({}),
      failures: async () => ({}),
      targets: async () => ({}),
      observations: async () => ({}),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      receipt: async () => ({}),
      log: async () => ({}),
      nodeSnapshot: async () => ({
        schema: 'node-snapshot/v1',
        nodeId: 'node-alpha',
        bootId: null,
        observedAt: NOW_ISO,
        revision: DIGEST_A,
        eventCursor: baseline.cursor,
        sections: {},
      }),
      nodeEvents: async (input) => {
        seenWaitMs.push(input.waitMs);
        return journal.read({
          after: input.after,
          limit: input.limit,
          waitMs: input.waitMs,
          sections: input.sections,
        });
      },
    };
    const processRequest = createResidentNodeReadProcessor({ handlers });
    const client = createNodeReadOnlyClient({
      delivery: (req) => processRequest(null, req),
    });

    /* Launch MAX_WAITING_READ_REQUESTS (4) concurrent long-pollers. */
    const activeWaiters = Array.from({ length: MAX_WAITING_READ_REQUESTS }, () =>
      readNodeEvents(client, { after: baseline.cursor, waitMs: 5_000 }),
    );
    /* Yield so the 4 long-pollers occupy all 4 waiter slots. */
    await Promise.resolve();
    await Promise.resolve();

    /* 5th waiter gets clamped to waitMs: 0 and returns idle immediately! */
    const fifthStart = performance.now();
    const fifth = await readNodeEvents(client, {
      after: baseline.cursor,
      waitMs: 5_000,
    });
    const fifthMs = performance.now() - fifthStart;
    expect(fifth.status).toBe('ok');
    if (fifth.status === 'ok') expect(fifth.data.status).toBe('idle');
    expect(fifthMs).toBeLessThan(1_000);
    expect(seenWaitMs.at(-1)).toBe(0);

    /* Concurrent node-snapshot-read also finishes immediately without being blocked by waiters. */
    const snapStart = performance.now();
    const snap = await readNodeSnapshot(client);
    const snapMs = performance.now() - snapStart;
    expect(snap.status).toBe('ok');
    expect(snapMs).toBeLessThan(1_000);

    /* Appending a live event wakes all 4 long-pollers immediately! */
    const wakeStart = performance.now();
    const live = await journal.append({
      occurredAt: NOW_ISO,
      section: 'apps',
      kind: 'app.started',
      subject: { kind: 'app', id: 'shop/primary/production:api' },
      sectionRevision: null,
      data: { woke: true },
    });
    const woken = await Promise.all(activeWaiters);
    expect(performance.now() - wakeStart).toBeLessThan(1_000);
    for (const page of woken) {
      expect(page.status).toBe('ok');
      if (page.status === 'ok') {
        expect(page.data.status).toBe('events');
        expect(page.data.events[0]?.cursor).toBe(live.cursor);
      }
    }

    /* followNodeEvents yields live events and echoes ignoredFields cleanly on raw requests. */
    const abort = new AbortController();
    const seenCursors: string[] = [];
    const follower = (async () => {
      for await (const outcome of followNodeEvents(
        client,
        { after: live.cursor, waitMs: 2_000 },
        { signal: abort.signal },
      )) {
        if (outcome.status === 'ok' && outcome.data.status === 'events') {
          for (const ev of outcome.data.events) seenCursors.push(ev.cursor);
          abort.abort();
        }
      }
    })();
    const followed = await journal.append({
      occurredAt: NOW_ISO,
      section: 'apps',
      kind: 'app.healthy',
      subject: { kind: 'app', id: 'shop/primary/production:api' },
      sectionRevision: null,
      data: {},
    });
    await follower;
    expect(seenCursors).toEqual([followed.cursor]);

    const rawWithIgnored = await processRequest(null, {
      schema: 'resident-node-read-request/v1',
      requestId: randomUUID(),
      operation: 'node-events-read',
      after: followed.cursor,
      futureFilter: 'abc',
    });
    expect(rawWithIgnored.status).toBe('ok');
    if (
      rawWithIgnored.status === 'ok' &&
      rawWithIgnored.operation === 'node-events-read'
    ) {
      expect(rawWithIgnored.result.ignoredFields).toEqual(['futureFilter']);
    }
  });
});
