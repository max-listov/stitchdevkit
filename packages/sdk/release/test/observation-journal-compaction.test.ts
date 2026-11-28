import { expect, test } from 'bun:test';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  appendObservationEvent,
  compactObservationJournal,
  readObservationJournal,
} from '../src/node/observation/observation-journal.ts';

const tempRoot = temporaryRoots();

function append(root: string, number: number) {
  return appendObservationEvent(root, {
    eventId: `compaction-${number}`,
    eventType: 'release.fixture/v1',
    occurredAt: '2026-10-18T00:00:00Z',
    observation: {
      schemaVersion: 1,
      projectId: 'fixture',
      deploymentId: 'primary',
      environment: 'production',
    },
    invocationId: '10000000-0000-4000-8000-000000000001',
    attemptId: null,
    sha: 'a'.repeat(40),
    payload: {},
  });
}

test('a fixed cutoff retains newer events and a retry cannot move retention backwards', async () => {
  const root = await tempRoot('journal-fixed-cutoff-');
  const first = await append(root, 1);
  const second = await append(root, 2);
  const third = await append(root, 3);
  expect(
    await compactObservationJournal({ runtimeRoot: root, throughCursor: second.cursor }),
  ).toEqual({
    removed: 2,
    discardedThrough: second.cursor,
  });
  const fourth = await append(root, 4);
  const retention = path.join(root, 'state/runtime/observation/retention.json');
  const before = await readFile(retention);
  expect(
    await compactObservationJournal({ runtimeRoot: root, throughCursor: first.cursor }),
  ).toEqual({
    removed: 0,
    discardedThrough: second.cursor,
  });
  expect(await readFile(retention)).toEqual(before);
  const page = await readObservationJournal({ runtimeRoot: root });
  expect(page.status).toBe('ok');
  if (page.status === 'ok')
    expect(page.records.map((row) => row.cursor)).toEqual([third.cursor, fourth.cursor]);
  await compactObservationJournal({ runtimeRoot: root, retain: 1 });
  const retained = await readObservationJournal({ runtimeRoot: root });
  if (retained.status !== 'ok') throw new Error('expected retained page');
  expect(retained.records.map((row) => row.cursor)).toEqual([fourth.cursor]);
});

test('a failure during unlink leaves a durable boundary and never reuses an expired cursor', async () => {
  const root = await tempRoot('journal-unlink-failure-');
  const first = await append(root, 1);
  const second = await append(root, 2);
  const directory = path.join(root, 'state/runtime/observation');
  const obstruction = path.join(directory, 'entries', `${first.cursor}.json`);
  await rm(obstruction);
  await mkdir(obstruction);
  await expect(
    compactObservationJournal({ runtimeRoot: root, throughCursor: second.cursor }),
  ).rejects.toThrow();
  expect(
    JSON.parse(await readFile(path.join(directory, 'retention.json'), 'utf8'))
      .discardedThrough,
  ).toBe(2);
  const page = await readObservationJournal({ runtimeRoot: root });
  if (page.status !== 'ok') throw new Error('expected retired entries hidden');
  expect(page.records).toEqual([]);
  expect((await append(root, 3)).cursor).toBe('v1-00000000000000000003');
  await rm(obstruction, { recursive: true });
  await compactObservationJournal({ runtimeRoot: root, throughCursor: second.cursor });
  expect((await append(root, 4)).cursor).toBe('v1-00000000000000000004');
});
