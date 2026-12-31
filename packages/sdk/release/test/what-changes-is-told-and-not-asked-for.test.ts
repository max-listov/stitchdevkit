import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { StageLog } from '../src/engine/stage-log.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { appendObservationEvent } from '../src/node/observation/observation-journal.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { LocalStageProgress } from '../src/progress/local-stage-progress.ts';
import { ReleaseProgress } from '../src/progress/progress-stream.ts';
import { attemptLogFileName } from '../src/release/log-artifact-contract.ts';
import {
  placesAsWritten,
  runAdmissionsFile,
  runQueueFile,
  untilPlacesChange,
} from '../src/run/admission-registry.ts';
import {
  makeLifecycleEvent,
  makeObservationIdentity,
  writeObservationCatalog,
} from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();

async function node() {
  const root = await tempRoot('told-');
  const stateRoot = path.join(root, 'apps');
  const runtimeRoot = path.join(root, 'srv/shop');
  const catalogFile = path.join(stateRoot, 'catalog.json');
  await mkdir(stateRoot, { recursive: true });
  await mkdir(runtimeRoot, { recursive: true });
  const identity = makeObservationIdentity('shop');
  await writeObservationCatalog(catalogFile, 1, [{ identity, runtimeRoot }]);
  const exporter = createNodeReleaseObservationExporter({
    catalogFile,
    stateRoot: path.join(root, 'node-release-observation'),
  });
  const journal = createNodeEventJournal({ stateRoot });
  let passes = 0;
  let isBroken = false;
  const indexer = () =>
    createNodeEventIndexer({
      journal,
      stateRoot,
      runSource: null,
      gateIndexDir: path.join(root, 'gates'),
      publicationRoot: path.join(root, 'publications'),
      journals: async () => [runtimeRoot],
      leastPauseMs: 20,
      readObservations: async (request) => {
        passes += 1;
        if (isBroken) throw new Error('unreadable');
        return await exporter.reconcileAndRead(request);
      },
    });
  return {
    indexer,
    passes: () => passes,
    breaks: (now: boolean) => {
      isBroken = now;
    },
    release: (step: number) =>
      appendObservationEvent(runtimeRoot, makeLifecycleEvent(identity, step)),
    seen: async () => (await journal.read({ after: null, limit: 100 })).events.length,
  };
}

test('a release wakes the indexer, and without one it does nothing', async () => {
  const { indexer, passes, release, seen } = await node();
  /* Written while nobody listened: the first pass reads it. */
  await release(1);
  const first = indexer();
  first.start();
  await until(async () => (await seen()) === 1);
  await release(2);
  await until(async () => (await seen()) === 2);
  // sleeps: the pass that takes in what the last one may have read past.
  await Bun.sleep(300);
  const before = passes();
  // sleeps: a window with no event in it, long enough for the period of two seconds there was.
  await Bun.sleep(2_500);
  expect(passes()).toBe(before);

  await first.close();
  await release(3);
  const again = indexer();
  again.start();
  await until(async () => (await seen()) === 3);
  await again.close();
});

test('a source that could not be read is owed, though nothing changes any more', async () => {
  const { breaks, indexer, passes, release, seen } = await node();
  breaks(true);
  const reads = indexer();
  reads.start();
  await release(1);
  await until(() => passes() > 0);
  expect(await seen()).toBe(0);
  breaks(false);
  await until(async () => (await seen()) === 1, 10_000);
  await reads.close();
});

test('a place given back while a run asks ends its next pause at once', async () => {
  const root = await tempRoot('places-');
  await writeFile(runAdmissionsFile(root), 'one');
  const asked = await placesAsWritten(root);
  await writeFile(runAdmissionsFile(root), 'another');
  /* Longer than the test may take: only the change ends it. */
  await untilPlacesChange(root, 600_000, undefined, asked);

  const left = untilPlacesChange(root, 600_000);
  // sleeps: the pause has begun, so that the line changes after it.
  await Bun.sleep(100);
  await writeFile(runQueueFile(root), 'nobody');
  await left;

  const stop = new AbortController();
  const stopped = untilPlacesChange(root, 600_000, stop.signal);
  stop.abort(new Error('the run was stopped'));
  await expect(stopped).rejects.toThrow('the run was stopped');
});

test('a stage is carried when it is written, not when the release ends', async () => {
  const root = await tempRoot('stages-');
  const sha = 'a'.repeat(40);
  const [invocationId, attemptId] = [randomUUID(), randomUUID()];
  const at = new Date().toISOString();
  const logFile = attemptLogFileName(sha, attemptId);
  const progress = new ReleaseProgress(path.join(root, 'progress.ndjson'), invocationId);
  const seen: string[] = [];
  progress.watch((event) => void seen.push(event.kind));
  /* The release starts later than whoever carries its stages: neither the pointer nor the log is there. */
  const stages = new LocalStageProgress(progress, root, invocationId, sha);
  const log = new StageLog(path.join(root, 'state/runtime/attempts', logFile), []);
  await mkdir(path.join(root, 'state/runtime/invocations'), { recursive: true });
  await writeFile(
    path.join(root, 'state/runtime/invocations', `${invocationId}.json`),
    JSON.stringify({
      ...{ schemaVersion: 1, invocationId, attemptId, sha, logFile },
      ...{ attemptFile: `${sha}-${attemptId}.json`, startedAt: at, updatedAt: at },
    }),
  );
  log.stageStarted('prepare', 'Prepare', 1);
  await log.flush();
  await until(() => seen.length === 1);
  log.stageStarted('verify', 'Verify', 2);
  await log.flush();
  await until(() => seen.length === 2);
  await stages.finish();
  expect(seen).toEqual(['stage.started', 'stage.started']);
  progress.dispose();
});
