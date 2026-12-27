import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { resolveRunEnvelope } from '../src/run/envelope.ts';
import {
  type RunEnvelopePolicy,
  RunEnvelopePolicySchema,
} from '../src/run/envelope-contract.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const SLICE_PATH = 'dev.slice/dev-workload.slice';

const ALWAYS = {
  async scopeLimits() {
    return true;
  },
};

function policy(input: {
  memoryMb: number;
  concurrentRuns: number;
  slicePercent?: number;
}): RunEnvelopePolicy {
  return RunEnvelopePolicySchema.parse({
    budget: { memoryMb: input.memoryMb, cpuPercent: 100, scratchMb: 512 },
    concurrentRuns: input.concurrentRuns,
    placement: {
      manager: 'system',
      slice: 'dev-workload.slice',
      ...(input.slicePercent === undefined ? {} : { slicePercent: input.slicePercent }),
    },
  });
}

/** A cgroup tree whose slice has `memoryMax` (a byte count or `max`), or no slice at all for `null`. */
async function cgroupRoot(memoryMax: string | null): Promise<string> {
  const root = await tempRoot('cgroup-slice-share-');
  if (memoryMax !== null) {
    await mkdir(path.join(root, SLICE_PATH), { recursive: true });
    await writeFile(path.join(root, SLICE_PATH, 'memory.max'), `${memoryMax}\n`);
  }
  return root;
}

function resolve(input: Parameters<typeof policy>[0], root: string) {
  return resolveRunEnvelope({
    policy: policy(input),
    probe: ALWAYS,
    machineCpuCount: 12,
    cgroup: null,
    cgroupRoot: root,
  });
}

/*
 * The envelope divided the machine and said nothing about the slice the runs live in. The
 * slice has its own limit, shared with the node's other tenants, and that limit — not the
 * machine's memory — is what kills a gate. A node that names a `slicePercent` has its budget
 * checked against that limit where the kernel keeps it.
 */
describe('a run budget is checked against the share of the slice it lives in', () => {
  test('a budget inside the share is granted, and the same budget outside it is refused with both numbers', async () => {
    const root = await cgroupRoot(String(16 * GIB));
    /* 1 run x 6 GiB is 37.5% of 16 GiB. */
    expect(
      await resolve({ memoryMb: 6_144, concurrentRuns: 1, slicePercent: 40 }, root),
    ).toMatchObject({
      status: 'bounded',
    });
    const refused = await resolve(
      { memoryMb: 6_144, concurrentRuns: 1, slicePercent: 30 },
      root,
    );
    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
    if (refused.status !== 'refused') throw new Error('expected a refusal');
    expect(refused.detail).toContain(
      '1 run(s) at 6144 MiB each ask 37.5% of dev-workload.slice (16.0 GiB)',
    );
    expect(refused.detail).toContain('past the 30% share');
  });

  test('every concurrent run asks for its own budget', async () => {
    const root = await cgroupRoot(String(16 * GIB));
    expect(
      await resolve({ memoryMb: 6_144, concurrentRuns: 1, slicePercent: 40 }, root),
    ).toMatchObject({
      status: 'bounded',
    });
    expect(
      await resolve({ memoryMb: 6_144, concurrentRuns: 2, slicePercent: 40 }, root),
    ).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
  });

  test('a slice with no limit has no share to divide, and one that cannot be read cannot be checked', async () => {
    expect(
      await resolve(
        { memoryMb: 1_024, concurrentRuns: 1, slicePercent: 50 },
        await cgroupRoot('max'),
      ),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-slice-unbounded' });
    expect(
      await resolve(
        { memoryMb: 1_024, concurrentRuns: 1, slicePercent: 50 },
        await cgroupRoot(null),
      ),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-slice-unreadable' });
    expect(
      await resolve(
        { memoryMb: 1_024, concurrentRuns: 1, slicePercent: 50 },
        await cgroupRoot('not a size'),
      ),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-slice-unreadable' });
  });

  test('a policy that names no share is judged exactly as before, whatever the slice holds', async () => {
    for (const root of [
      await cgroupRoot('max'),
      await cgroupRoot(null),
      await cgroupRoot('1024'),
    ])
      expect(await resolve({ memoryMb: 6_144, concurrentRuns: 1 }, root)).toMatchObject({
        status: 'bounded',
      });
  });

  test('the share is a percentage of a limit: zero and more than all of it are not policies', () => {
    for (const slicePercent of [0, -5, 101])
      expect(
        RunEnvelopePolicySchema.safeParse({
          budget: { memoryMb: 1_024, cpuPercent: 100, scratchMb: 512 },
          concurrentRuns: 1,
          placement: { manager: 'system', slice: 'dev-workload.slice', slicePercent },
        }).success,
      ).toBe(false);
  });
});
