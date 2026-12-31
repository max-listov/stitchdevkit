import { expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type ObservationJournalRecord,
  ObservationJournalRecordSchema,
} from '../src/node/observation/observation-event-input.ts';
import { cursorOf } from '../src/node/observation/observation-journal-layout.ts';
import { createNodeReleaseObservationExporter } from '../src/node/observation/release-exporter.ts';
import { foldReleaseEvent } from '../src/release-history/fold.ts';
import { createReleaseHistoryFollower } from '../src/release-history/follow.ts';
import { readNodeReleases } from '../src/release-history/read.ts';
import { releaseLogsOf } from '../src/release-history/release-logs.ts';
import {
  createLargeSyntheticIndexFixture,
  createLiveLogCacheFixture,
  makeObservationIdentity,
} from './fixtures/observation-index-cache-fixture.ts';

const tempRoot = temporaryRoots();
const live = `rlf1_${'a'.repeat(43)}`;

const record = (state: string, minute: number, more: object = {}) =>
  ObservationJournalRecordSchema.parse({
    schemaVersion: 1,
    cursor: cursorOf(minute),
    eventId: crypto.randomUUID(),
    eventType: 'release.lifecycle/v1',
    occurredAt: new Date(Date.UTC(2026, 9, 10, 9, minute)).toISOString(),
    observation: makeObservationIdentity('shop'),
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: null,
    sha: 'a'.repeat(40),
    payload: { state, operatorStage: 'verify', ...more },
  }) satisfies ObservationJournalRecord;

test('a release that goes on carries the reference its log is read by, and one that ended does not', () => {
  const begun = foldReleaseEvent(null, record('running', 1, { liveLogReference: live }));
  expect(begun.liveLog).toBe(live);
  const later = foldReleaseEvent(begun, record('running', 2));
  expect(later.liveLog).toBe(live);
  const over = foldReleaseEvent(later, record('verified', 3, { liveLogReference: live }));
  expect(over.liveLog).toBeNull();
  /* What another version writes there costs the release this field alone. */
  const unread = foldReleaseEvent(null, record('running', 1, { liveLogReference: 'x' }));
  expect(unread.liveLog).toBeNull();
});

test('the reference in the history opens the log of a release that goes on', async () => {
  const root = await tempRoot('release-log-');
  const made = await createLiveLogCacheFixture(root);
  const history = path.join(root, 'release-history');
  const exporter = createNodeReleaseObservationExporter({
    catalogFile: made.catalogFile,
    stateRoot: made.stateRoot,
    nodeId: 'fixture',
  });
  await exporter.reconcileAndRead({ after: null, limit: 10 });
  const { state } = await exporter.readIndexState();
  await createReleaseHistoryFollower({
    root: history,
    publicationRoot: path.join(root, 'publications'),
    deployments: async () => Object.values(state.checkpoints),
  }).follow();
  const [release] = (await readNodeReleases({}, history)).releases;
  if (!release?.liveLog) throw new Error('the release names no log');
  expect(release.liveLog).toBe(made.reference);
  expect(releaseLogsOf(state, release)).toEqual({ receipt: null, log: made.reference });
  const log = await exporter.readLiveLog({
    reference: release.liveLog,
    after: null,
  });
  expect(log.status).toBe('live');
});

test('the log of a release begins with the build made ahead for it and has every attempt in order', async () => {
  const root = await tempRoot('release-log-');
  const made = await createLiveLogCacheFixture(root);
  const attempts = path.join(made.runtimeRoot, 'state/runtime/attempts');
  const [own = ''] = (await readdir(attempts)).filter((name) => name.endsWith('.json'));
  const last = await Bun.file(path.join(attempts, own)).json();
  const began = Date.parse(last.startedAt);
  const at = (minutes: number) => new Date(began + minutes * 60_000).toISOString();
  const write = async (
    said: string,
    more: { command: string; invocationId: string | null; from: number; to: number },
    sha = last.sha,
  ) => {
    const { from, to, ...rest } = more;
    const attemptId = crypto.randomUUID();
    const file = path.join(attempts, `${sha}-${attemptId}`);
    await writeFile(
      `${file}.json`,
      JSON.stringify({
        ...last,
        ...rest,
        attemptId,
        startedAt: at(from),
        finishedAt: at(to),
      }),
    );
    const line = (text: string) =>
      `${JSON.stringify({ timestamp: at(from), type: 'output', stage: 'prepare', text, hidden: false })}\n`;
    /* The writer was killed inside its last line. */
    await writeFile(
      `${file}.log.jsonl`,
      `${line(`${said} 1`)}${line(`${said} 2`)}{"timestamp":`,
    );
  };
  const ahead = { command: 'prewarm', invocationId: null };
  await write('retried', {
    command: 'auto',
    invocationId: last.invocationId,
    from: -4,
    to: -3,
  });
  await write('ahead', { ...ahead, from: -8, to: -6 });
  /* Not of this release: another commit, an earlier release of the commit with its build, a build that goes on. */
  await write('stranger', { ...ahead, from: -8, to: -6 }, 'b'.repeat(40));
  await write('older', {
    command: 'auto',
    invocationId: crypto.randomUUID(),
    from: -20,
    to: -15,
  });
  await write('older ahead', { ...ahead, from: -30, to: -21 });
  await write('later', { ...ahead, from: -1, to: 5 });
  await writeFile(path.join(attempts, `${last.sha}-damaged.json`), '{');

  const exporter = createNodeReleaseObservationExporter({
    catalogFile: made.catalogFile,
    stateRoot: made.stateRoot,
    nodeId: 'fixture',
  });
  await exporter.reconcile();
  const readAll = async (maxLines: number) => {
    const told: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const read = await exporter.readLiveLog({
        reference: made.reference,
        after,
        maxLines,
      });
      if (!('entries' in read)) throw new Error(`the log answered ${read.status}`);
      told.push(...read.entries.map(({ text }) => text));
      after = read.nextCursor;
      if (read.status !== 'truncated') return { told, status: read.status };
    }
    throw new Error('the log has no end');
  };
  const whole = ['ahead 1', 'ahead 2', 'retried 1', 'retried 2', 'Build'];
  expect(await readAll(100)).toEqual({ told: whole, status: 'live' });
  expect(await readAll(1)).toEqual({ told: whole, status: 'live' });

  await writeFile(
    path.join(attempts, own),
    JSON.stringify({ ...last, status: 'verified', finishedAt: at(1) }),
  );
  expect(await readAll(100)).toEqual({ told: whole, status: 'ended' });
});

test('the last receipt and the last log of a release are named, not those of its neighbour', async () => {
  const root = await tempRoot('release-log-');
  const { stateRoot, catalogFile } = await createLargeSyntheticIndexFixture({
    root,
    recordCount: 3,
    envValueBytes: 1,
  });
  const exporter = createNodeReleaseObservationExporter({ catalogFile, stateRoot });
  const { state } = await exporter.readIndexState();
  const [one, two, other] = state.records.flatMap((entry) =>
    entry.kind === 'event' ? [entry.event] : [],
  );
  if (!one || !two || !other) throw new Error('three events are expected');
  const id = one.event.invocationId;
  const later = `rlf1_${'b'.repeat(43)}`;
  Object.assign(one, { receiptReference: 'nrr1_old', logReference: 'nrl1_stage' });
  Object.assign(one.event.payload, { liveLogReference: live });
  Object.assign(two, { receiptReference: 'nrr1_new' });
  Object.assign(two.event.payload, { liveLogReference: later });
  Object.assign(two.event, { invocationId: id });
  Object.assign(other, { receiptReference: 'nrr1_other' });
  expect(releaseLogsOf(state, { id })).toEqual({
    receipt: 'nrr1_new',
    log: later,
  });
});
