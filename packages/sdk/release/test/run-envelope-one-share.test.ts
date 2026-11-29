import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { NODE_RUN_ENVELOPE_FILE, readNodeRunPolicy } from '../src/node/run-policy.ts';
import { RunEnvelopePolicySchema, resolveRunEnvelope } from '../src/run/envelope.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

const tempRoot = temporaryRoots();
const GIB = 1024 ** 3;
const SLICE_PATH = 'dev.slice/dev-workload.slice';
const CPUS = 12;

const ALWAYS = {
  async scopeLimits() {
    return true;
  },
};

/** A cgroup tree whose slice holds `memory.max`, and `cpu.max` when one is given. */
async function cgroupRoot(limits: { memory: number; cpuMax?: string }): Promise<string> {
  const root = await tempRoot('cgroup-one-share-');
  await mkdir(path.join(root, SLICE_PATH), { recursive: true });
  await writeFile(path.join(root, SLICE_PATH, 'memory.max'), `${limits.memory}\n`);
  if (limits.cpuMax !== undefined)
    await writeFile(path.join(root, SLICE_PATH, 'cpu.max'), `${limits.cpuMax}\n`);
  return root;
}

function placed(input: {
  memoryMb: number;
  cpuPercent: number;
  slicePercent: number;
  concurrentRuns?: number;
}) {
  return RunEnvelopePolicySchema.parse({
    budget: { memoryMb: input.memoryMb, cpuPercent: input.cpuPercent, scratchMb: 512 },
    concurrentRuns: input.concurrentRuns ?? 1,
    placement: {
      manager: 'system',
      slice: 'dev-workload.slice',
      slicePercent: input.slicePercent,
    },
  });
}

function resolve(policy: ReturnType<typeof placed>, root: string) {
  return resolveRunEnvelope({
    policy,
    probe: ALWAYS,
    machineCpuCount: CPUS,
    cgroup: null,
    cgroupRoot: root,
  });
}

/*
 * One number divides the slice. Memory is a share of the slice's `memory.max`; CPU is the same
 * share of the slice's CPU capacity (its `cpu.max`, else the machine's cores), so an operator
 * reading the node file sees the one figure that acts on both.
 */
describe('memory and CPU are limited by the same share of the slice', () => {
  test('one number: each limit passes at its edge and fails one step past it', async () => {
    const root = await cgroupRoot({ memory: 16 * GIB });
    /* 40% of 16 GiB is 6553.6 MiB; 40% of 12 cores is 480%. */
    const edge = { slicePercent: 40, memoryMb: 6_553, cpuPercent: 480 };
    expect(await resolve(placed(edge), root)).toMatchObject({ status: 'bounded' });

    const memoryPast = await resolve(placed({ ...edge, memoryMb: 6_554 }), root);
    expect(memoryPast).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
    if (memoryPast.status !== 'refused') throw new Error('expected a refusal');
    expect(memoryPast.detail).toContain('MiB');

    const cpuPast = await resolve(placed({ ...edge, cpuPercent: 481 }), root);
    expect(cpuPast).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
    if (cpuPast.status !== 'refused') throw new Error('expected a refusal');
    expect(cpuPast.detail).toContain('% CPU');
    expect(cpuPast.detail).toContain('past the 40% share');
  });

  test('lowering the one number tightens both limits', async () => {
    const root = await cgroupRoot({ memory: 16 * GIB });
    const budget = { memoryMb: 4_096, cpuPercent: 300 };
    expect(await resolve(placed({ ...budget, slicePercent: 40 }), root)).toMatchObject({
      status: 'bounded',
    });
    /* At 30%: memory allows 4915 MiB (still fits), CPU allows 360% (still fits). */
    expect(await resolve(placed({ ...budget, slicePercent: 30 }), root)).toMatchObject({
      status: 'bounded',
    });
    /* At 20%: memory allows 3276 MiB and CPU allows 240%: both are past it. */
    const refused = await resolve(placed({ ...budget, slicePercent: 20 }), root);
    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
    const memoryOnly = await resolve(
      placed({ memoryMb: 4_096, cpuPercent: 100, slicePercent: 20 }),
      root,
    );
    expect(memoryOnly).toMatchObject({ status: 'refused' });
    const cpuOnly = await resolve(
      placed({ memoryMb: 1_024, cpuPercent: 300, slicePercent: 20 }),
      root,
    );
    expect(cpuOnly).toMatchObject({ status: 'refused' });
  });

  test('every concurrent run asks for its own CPU', async () => {
    const root = await cgroupRoot({ memory: 64 * GIB });
    /* 50% of 12 cores is 600%: three runs at 200% fit, four do not. */
    const base = { memoryMb: 512, cpuPercent: 200, slicePercent: 50 };
    expect(await resolve(placed({ ...base, concurrentRuns: 3 }), root)).toMatchObject({
      status: 'bounded',
    });
    expect(await resolve(placed({ ...base, concurrentRuns: 4 }), root)).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
  });

  test("the slice's own CPU quota is the capacity the share divides", async () => {
    /* The slice may use two cores: 50% of that is 100%, whatever the machine has. */
    const root = await cgroupRoot({ memory: 64 * GIB, cpuMax: '200000 100000' });
    const base = { memoryMb: 512, slicePercent: 50 };
    expect(await resolve(placed({ ...base, cpuPercent: 100 }), root)).toMatchObject({
      status: 'bounded',
    });
    expect(await resolve(placed({ ...base, cpuPercent: 150 }), root)).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-slice',
    });
    /* `max` is no quota: the machine's cores are the capacity. */
    const unlimited = await cgroupRoot({ memory: 64 * GIB, cpuMax: 'max 100000' });
    expect(await resolve(placed({ ...base, cpuPercent: 600 }), unlimited)).toMatchObject({
      status: 'bounded',
    });
  });

  test('a CPU limit that is not a quota cannot be checked and is refused by name', async () => {
    const root = await cgroupRoot({ memory: 64 * GIB, cpuMax: 'garbage' });
    expect(
      await resolve(placed({ memoryMb: 512, cpuPercent: 100, slicePercent: 50 }), root),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-slice-unreadable' });
  });
});

describe('a v2 policy has no machine share', () => {
  test('the schema refuses machineSharePercent, so the figure cannot come back', () => {
    expect(
      RunEnvelopePolicySchema.safeParse({
        budget: { memoryMb: 512, cpuPercent: 100, scratchMb: 128 },
        concurrentRuns: 1,
        machineSharePercent: 50,
      }).success,
    ).toBe(false);
  });

  test('without a share the CPU budget is judged against the whole machine', async () => {
    const policy = RunEnvelopePolicySchema.parse({
      budget: { memoryMb: 512, cpuPercent: 600, scratchMb: 128 },
      concurrentRuns: 2,
    });
    /* 2 x 600% is the machine on 12 cores and more than it on 8. */
    expect(
      await resolveRunEnvelope({ policy, probe: ALWAYS, machineCpuCount: 12 }),
    ).toMatchObject({ status: 'bounded' });
    expect(
      await resolveRunEnvelope({ policy, probe: ALWAYS, machineCpuCount: 8 }),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-exceeds-machine' });
  });
});

const BUDGET = { memoryMb: 512, cpuPercent: 50, scratchMb: 128 };

async function nodeWith(options: { file?: Record<string, unknown> }): Promise<string> {
  const profileFile = await stagedProfile(baseProfile);
  if (options.file)
    await writeFile(
      path.join(path.dirname(profileFile), NODE_RUN_ENVELOPE_FILE),
      JSON.stringify(options.file),
    );
  return profileFile;
}

describe('the node policy file is read as v2 and nothing else', () => {
  test('a v2 file is the node policy', async () => {
    const profileFile = await nodeWith({
      file: {
        schema: 'node-run-envelope/v2',
        policy: {
          budget: BUDGET,
          concurrentRuns: 2,
          placement: { manager: 'system', slice: 'dev-workload.slice', slicePercent: 40 },
        },
      },
    });
    const node = await readNodeRunPolicy(profileFile);
    expect(node?.policy.concurrentRuns).toBe(2);
    expect(node?.policy.placement?.slicePercent).toBe(40);
  });

  test('a v2 file that still carries machineSharePercent is refused by name', async () => {
    const profileFile = await nodeWith({
      file: {
        schema: 'node-run-envelope/v2',
        policy: { budget: BUDGET, concurrentRuns: 1, machineSharePercent: 50 },
      },
    });
    await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
      /run-envelope-unreadable:.*machineSharePercent/s,
    );
  });

  test('a v1 file is refused by name, and so is a profile that carries the policy', async () => {
    const v1 = await nodeWith({
      file: {
        schema: 'node-run-envelope/v1',
        policy: { budget: BUDGET, concurrentRuns: 1, machineSharePercent: 50 },
      },
    });
    await expect(readNodeRunPolicy(v1)).rejects.toThrow(
      /run-envelope-unreadable:.*not a node-run-envelope\/v2 document/s,
    );
    const legacyProfile = {
      ...baseProfile,
      runEnvelope: { budget: BUDGET, concurrentRuns: 1, machineSharePercent: 60 },
    };
    expect(HostAppsProfileSchema.safeParse(legacyProfile).success).toBe(false);
    const legacyProfileFile = await stagedProfile(legacyProfile);
    await writeFile(
      path.join(path.dirname(legacyProfileFile), NODE_RUN_ENVELOPE_FILE),
      JSON.stringify({
        schema: 'node-run-envelope/v2',
        policy: { budget: BUDGET, concurrentRuns: 1 },
      }),
    );
    await expect(readNodeRunPolicy(legacyProfileFile)).rejects.toThrow(
      /run-envelope-unreadable:.*runEnvelope/s,
    );
  });

  test('an unknown file version is refused', async () => {
    const profileFile = await nodeWith({
      file: {
        schema: 'node-run-envelope/v3',
        policy: { budget: BUDGET, concurrentRuns: 1 },
      },
    });
    await expect(readNodeRunPolicy(profileFile)).rejects.toThrow(
      'run-envelope-unreadable',
    );
  });
});
