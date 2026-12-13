import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createNodeEventIndexer } from '../src/node/events/indexer.ts';
import { createNodeEventJournal } from '../src/node/events/journal.ts';
import { NODE_RUN_ENVELOPE_FILE } from '../src/node/run-policy.ts';
import { NODE_RUN_QUEUE_POLICY_FILE } from '../src/node/run-queue-policy.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
} from '../src/publication/observation.ts';
import { admitRun, releaseRun } from '../src/run/admission.ts';
import { enterRunQueue } from '../src/run/admission-queue.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();

/*
 * A watcher of the node follows its event journal instead of polling the disk, so the journal must
 * carry what the watcher wakes for: a run queued, started and finished, and a publication moving
 * through its stages. Neither was written on any node: the run source returned at once when no
 * profile was named, and the publication source read a registry nothing wrote.
 */
test('a run and a publication each reach the journal, with where to read them', async () => {
  const stateRoot = await tempRoot('node-events-runs-state-');
  const publicationRoot = await tempRoot('node-events-publications-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
    JSON.stringify({
      schema: 'node-run-envelope/v2',
      policy: {
        budget: { memoryMb: 512, cpuPercent: 50, scratchMb: 64 },
        concurrentRuns: 1,
      },
    }),
  );
  const history = publicationRun('0.9.0');
  await appendPublicationEvent({
    root: publicationRoot,
    run: history,
    transition: {
      stage: 'publish',
      state: 'verified',
      transitionOrdinal: 1,
      occurredAt: new Date().toISOString(),
      durationMs: 10,
    },
  });
  const journal = createNodeEventJournal({ stateRoot });
  const indexer = createNodeEventIndexer({
    journal,
    stateRoot,
    runSource: { profileFile },
    publicationRoot,
  });
  const kinds = async (after: string | null) => {
    const page = await journal.read({ after, limit: 50 });
    return {
      events: page.events.map((event) => ({
        kind: event.kind,
        section: event.section,
        ref: event.ref?.operation ?? null,
      })),
      head: page.head,
    };
  };

  const held = await admitRun({
    stateRoot,
    concurrentRuns: 1,
    label: 'app-alpha-build',
    place: {
      project: 'app-alpha',
      unit: 'devkit-run-0123456789ab.scope',
      manager: 'system',
    },
    kind: 'build',
  });
  if (held.status !== 'admitted') throw new Error('the free place was refused');
  const waiter = await enterRunQueue({
    stateRoot,
    label: 'app-alpha-gate',
    waitSeconds: 60,
    kind: 'gate',
  });
  await indexer.syncNow();
  const started = await kinds(null);
  expect(started.events).toEqual(
    expect.arrayContaining([
      { kind: 'run.started', section: 'runs', ref: 'node-snapshot-read' },
      { kind: 'run.queued', section: 'runs', ref: 'node-snapshot-read' },
    ]),
  );

  await waiter.leave();
  await releaseRun({ stateRoot, admissionId: held.admissionId });
  await indexer.syncNow();
  expect((await kinds(started.head)).events).toEqual([
    { kind: 'run.finished', section: 'runs', ref: 'node-snapshot-read' },
  ]);

  /*
   * The publication journal already holds one publication when the indexer first reads it: that
   * one is history, which the snapshot answers, and only what follows it is an event.
   */
  const head = (await kinds(null)).head;
  const run = publicationRun('1.2.3');
  await appendPublicationEvent({
    root: publicationRoot,
    run,
    transition: {
      stage: 'publish',
      state: 'running',
      transitionOrdinal: 1,
      occurredAt: new Date().toISOString(),
      durationMs: null,
    },
  });
  await indexer.syncNow();
  const published = await journal.read({ after: head, limit: 50 });
  expect(published.events.map((event) => [event.kind, event.section])).toEqual([
    ['release.transition', 'releases'],
  ]);
  expect(published.events[0]?.data).toMatchObject({
    publication: true,
    version: '1.2.3',
    stage: 'publish',
    state: 'running',
  });
  expect(published.events[0]?.ref).toEqual({
    operation: 'node-snapshot-read',
    input: { sections: ['releases'] },
  });

  const whole = await journal.read({ after: null, limit: 50 });
  expect(
    whole.events
      .filter((event) => event.section === 'releases')
      .map((event) => event.data?.version),
  ).toEqual(['1.2.3']);

  /* Indexed once: a second pass over the same journals adds nothing. */
  expect(await indexer.syncNow()).toBe(0);
});

function publicationRun(version: string): PublicationRunDeclaration {
  return {
    identity: {
      schemaVersion: 1,
      kind: 'publication',
      projectId: 'fixture',
      registry: 'npm',
      packageName: '@example/package',
    },
    invocationId: randomUUID(),
    sha: 'a'.repeat(40),
    version,
    plannedStages: ['publish', 'verify'],
  };
}

test('a wait and a run wholly between two reads reach the stream exactly once', async () => {
  const stateRoot = await tempRoot('between-reads-state-');
  const profileFile = await stagedProfile({ ...baseProfile, stateRoot });
  await writeFile(
    path.join(path.dirname(profileFile), NODE_RUN_QUEUE_POLICY_FILE),
    JSON.stringify({ schema: 'node-run-queue/v1', concurrentRuns: 1, stateRoot }),
  );
  const journal = createNodeEventJournal({ stateRoot });
  const reader = () =>
    createNodeEventIndexer({
      journal,
      stateRoot,
      runSource: { profileFile },
      publicationRoot: path.join(stateRoot, 'publications'),
    });
  const indexer = reader();
  await indexer.syncNow();
  const after = await journal.headCursor();
  const waiter = await enterRunQueue({
    stateRoot,
    label: 'short-wait',
    waitSeconds: 30,
    kind: 'test',
  });
  const run = await admitRun({
    stateRoot,
    waitId: waiter.waitId,
    concurrentRuns: 1,
    label: 'short-run',
    kind: 'test',
  });
  await waiter.leave();
  if (run.status !== 'admitted') throw new Error(run.reason);
  await run.release();
  await indexer.syncNow();
  const page = await journal.read({ after, limit: 10, sections: ['runs'] });
  expect(page.events.map((event) => event.kind)).toEqual([
    'run.queued',
    'run.started',
    'run.finished',
  ]);
  expect(page.events[0]?.data).toMatchObject({ label: 'short-wait', kind: 'test' });
  expect(page.events[1]?.data).toMatchObject({ label: 'short-run', kind: 'test' });
  expect(page.events.slice(1).map((event) => event.subject.id)).toEqual([
    run.admissionId,
    run.admissionId,
  ]);
  expect(await reader().syncNow()).toBe(0);
});
