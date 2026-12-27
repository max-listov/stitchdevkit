import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { admitRun } from '../src/run/admission.ts';
import { measureRunDisk, runDiskRefusal } from '../src/run/admission-disk.ts';
import { readRunAdmissions } from '../src/run/admission-registry.ts';
import type { RunWorkloadScope } from '../src/run/workload/scope.ts';

const tempRoot = temporaryRoots();
async function fixture() {
  const root = await tempRoot('admission-disk-');
  const scratch = path.join(root, 'scratch');
  const cache = path.join(root, 'cache');
  await mkdir(scratch);
  await mkdir(cache);
  const measurement = await measureRunDisk(scratch);
  const options = {
    stateRoot: path.join(root, 'state'),
    concurrentRuns: 10,
    label: 'disk-fixture',
    disk: { scratchRoot: scratch, bytes: 100, reserveBytes: 30_000_000_000 },
    measureDisk: async () => ({ ...measurement, freeBytes: 30_000_000_150 }),
  };
  const workload = (): RunWorkloadScope => ({
    unit: `devkit-workload-${randomUUID()}.scope`,
    manager: 'system',
    phase: 'pending',
  });
  return { root, scratch, cache, measurement, options, workload };
}

test('atomic disk reservation admits exactly one concurrent request, then releases', async () => {
  const f = await fixture();
  const outcomes = await Promise.all(
    [1, 2].map(() => admitRun({ ...f.options, workload: f.workload() })),
  );
  expect(outcomes.filter((entry) => entry.status === 'admitted')).toHaveLength(1);
  expect(outcomes.find((entry) => entry.status === 'refused')).toMatchObject({
    reason: 'run-admission-disk-insufficient',
    detail: expect.stringContaining('held=100 B'),
  });
  const first = outcomes.find((entry) => entry.status === 'admitted');
  if (first?.status !== 'admitted') throw new Error('missing admission');
  const held = (await readRunAdmissions(f.options.stateRoot)).admissions;
  expect(held[0]?.disk).toMatchObject({
    filesystem: f.measurement.filesystem,
    bytes: 100,
    root: f.scratch,
  });
  await first.release();
  const next = await admitRun({ ...f.options, workload: f.workload() });
  expect(next.status).toBe('admitted');
  if (next.status === 'admitted') await next.release();
});

test('filesystem accounting ignores other filesystems and preserves exact decimal reserve', () => {
  const request = { scratchRoot: '/tmp', bytes: 100, reserveBytes: 30_000_000_000 };
  const measured = { root: '/tmp', filesystem: 'tmp', freeBytes: 30_000_000_100 };
  expect(
    runDiskRefusal({
      request,
      measured,
      held: [{ disk: { root: '/other', filesystem: 'other', bytes: 500 } }],
    }),
  ).toBeNull();
  expect(
    runDiskRefusal({
      request,
      measured: { ...measured, freeBytes: 30_000_000_099 },
      held: [],
    }),
  ).toMatchObject({ reason: 'run-admission-disk-insufficient' });
  expect(runDiskRefusal({ request, measured, held: [{}] })).toMatchObject({
    reason: 'run-admission-disk-unverifiable',
  });
});

test('unknown disk evidence and scopeless reservations cannot admit', async () => {
  const f = await fixture();
  await expect(admitRun(f.options)).rejects.toThrow(
    'run-admission-resource-scope-required',
  );
  await expect(
    admitRun({
      ...f.options,
      workload: f.workload(),
      measureDisk: async () => {
        throw new Error('EIO fixture');
      },
    }),
  ).rejects.toThrow('EIO fixture');
  expect((await readRunAdmissions(f.options.stateRoot)).admissions).toEqual([]);
});

test('cache lease excludes maintenance and writers under the same atomic registry', async () => {
  const f = await fixture();
  const options = {
    ...f.options,
    measureDisk: async () => ({ ...f.measurement, freeBytes: 40_000_000_000 }),
  };
  const writer = await admitRun({
    ...options,
    workload: f.workload(),
    cache: { root: f.cache, mode: 'writer' },
  });
  expect(writer.status).toBe('admitted');
  const blocked = await admitRun({
    ...options,
    workload: f.workload(),
    cache: { root: f.cache, mode: 'maintenance' },
  });
  expect(blocked).toMatchObject({
    status: 'refused',
    reason: 'run-admission-cache-busy',
  });
  if (writer.status !== 'admitted') throw new Error('writer missing');
  await writer.release();
  const maintenance = await admitRun({
    ...options,
    workload: f.workload(),
    cache: { root: f.cache, mode: 'maintenance' },
  });
  expect(maintenance.status).toBe('admitted');
  expect(
    await admitRun({
      ...options,
      workload: f.workload(),
      cache: { root: f.cache, mode: 'writer' },
    }),
  ).toMatchObject({ reason: 'run-admission-cache-busy' });
  if (maintenance.status === 'admitted') await maintenance.release();
});

test('cache on an unreserved filesystem fails before acquiring a lease', async () => {
  const f = await fixture();
  await expect(
    admitRun({
      ...f.options,
      workload: f.workload(),
      measureDisk: async () => ({
        ...(await f.options.measureDisk()),
        filesystem: 'different-filesystem',
      }),
      cache: { root: f.cache, mode: 'writer' },
    }),
  ).rejects.toThrow('run-admission-cache-filesystem-mismatch');
  expect((await readRunAdmissions(f.options.stateRoot)).admissions).toEqual([]);
});
