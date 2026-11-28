import { expect, test } from 'bun:test';
import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { createNodeJobOwner } from '../src/node/job/node-job.ts';
import { DeclaredNodeJobSchema } from '../src/node/job/node-job-contract.ts';
import { createFileNodeJobStore } from '../src/node/job/node-job-store.ts';
import { createMemoryNodeJobStore } from './fixtures/memory-stores.ts';

const tempRoot = temporaryRoots();

function fixture(store = createMemoryNodeJobStore()) {
  let executions = 0;
  const owner = createNodeJobOwner({
    nodeId: 'node-alpha',
    bootId: async () => 'boot-one',
    store,
    declarations: [
      DeclaredNodeJobSchema.parse({
        name: 'publish-suite',
        label: 'Publish the sealed suite',
        command: '/opt/fixture/bin/publish',
        args: ['{revision}'],
        parameters: [{ name: 'revision', kind: 'enum', values: ['one', 'two'] }],
        limits: { timeoutMs: 1000, reserveMemoryMb: 16, resourceClass: 'light' },
      }),
    ],
    runner: {
      run: async () => {
        executions += 1;
        return { exitCode: 0, signal: null, reason: null };
      },
    },
  });
  return { owner, executions: () => executions };
}

test('one request id cannot stand for a different selector or arguments', async () => {
  const { owner } = fixture();
  const request = {
    requestId: crypto.randomUUID(),
    name: 'publish-suite',
    arguments: { revision: 'one' },
  };
  expect((await owner.start(request)).status).toBe('accepted');
  expect((await owner.start({ ...request, arguments: { revision: 'two' } })).status).toBe(
    'idempotency-conflict',
  );
  expect((await owner.start({ ...request, name: 'another-suite' })).status).toBe(
    'idempotency-conflict',
  );
  expect((await owner.start(request)).status).toBe('already-accepted');
});

test('independent durable owners share admission and recover an unindexed accepted record', async () => {
  const root = await tempRoot('job-request-');
  const first = fixture(createFileNodeJobStore(root));
  const second = fixture(createFileNodeJobStore(root));
  const request = {
    requestId: crypto.randomUUID(),
    name: 'publish-suite',
    arguments: { revision: 'one' },
  };
  const outcomes = await Promise.all([
    first.owner.start(request),
    second.owner.start(request),
  ]);
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
    'accepted',
    'already-accepted',
  ]);
  await until(
    () => first.executions() + second.executions() > 0,
    5_000,
    'the accepted job began executing',
  );
  expect(first.executions() + second.executions()).toBe(1);
  const accepted = outcomes.find((outcome) => outcome.status === 'accepted');
  if (!accepted || !('job' in accepted)) throw new Error('missing accepted job');
  await until(
    async () => (await first.owner.lookup(accepted.job.jobId))?.status === 'succeeded',
    5_000,
    'the accepted job succeeded',
  );
  await unlink(
    path.join(root, 'runtime-owner/jobs/requests', `${request.requestId}.txt`),
  );
  expect((await second.owner.start(request)).status).toBe('already-accepted');
  expect(
    (await second.owner.start({ ...request, arguments: { revision: 'two' } })).status,
  ).toBe('idempotency-conflict');
  expect(first.executions() + second.executions()).toBe(1);
});

test('simultaneous delivery accepts exactly one durable job', async () => {
  const { owner } = fixture();
  const request = {
    requestId: crypto.randomUUID(),
    name: 'publish-suite',
    arguments: { revision: 'one' },
  };
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, () => owner.start(request)),
  );
  expect(outcomes.filter((outcome) => outcome.status === 'accepted')).toHaveLength(1);
  expect(
    outcomes.filter((outcome) => outcome.status === 'already-accepted'),
  ).toHaveLength(7);
  expect(
    new Set(outcomes.flatMap((outcome) => ('job' in outcome ? [outcome.job.jobId] : []))),
  ).toHaveProperty('size', 1);
});
