import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { acquireRunScratch, measureDirectoryBytes } from 'stitchdevkit';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { HostAppsProfileSchema } from '../src/host-apps/profile.ts';
import { nodeRunAdmission, nodeRunEnvelope } from '../src/node/run-policy.ts';
import { NODE_SETTINGS_FILE } from '../src/node/settings/places.ts';
import { runAdmissionsFile } from '../src/run/admission-registry.ts';
import {
  createDefaultRunEnvelopeProbe,
  describeRunEnvelope,
  envelopedRunCommand,
  heldRunScope,
  resolveRunEnvelope,
  runEnvelopeCommand,
  sliceCgroupPath,
} from '../src/run/envelope.ts';
import {
  type RunEnvelopePolicy,
  RunEnvelopePolicySchema,
} from '../src/run/envelope-contract.ts';
import { userManagerPrefix } from '../src/run/envelope-stop.ts';
import { readRunPlaceRecord } from '../src/run/run-place-record.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

const nativeTest = testRequiring(
  missingFrom(needs.linux(), needs.root(), needs.systemd()),
);

const tempRoot = temporaryRoots();

/** A policy as the settings of the node beside a staged profile. */
async function writePolicy(
  profileFile: string,
  policy: RunEnvelopePolicy,
): Promise<void> {
  const { placement } = policy;
  await writeNodeSettings(path.dirname(profileFile), {
    places: policy.concurrentRuns,
    'run-budget': policy.budget,
    ...(placement === undefined
      ? {}
      : {
          'run-slice': {
            slice: placement.slice,
            ...(placement.slicePercent === undefined
              ? {}
              : { slicePercent: placement.slicePercent }),
          },
        }),
    ...(policy.admissionRoot === undefined
      ? {}
      : { 'queue-folder': policy.admissionRoot }),
  });
}

const POLICY: RunEnvelopePolicy = RunEnvelopePolicySchema.parse({
  budget: { memoryMb: 2_048, cpuPercent: 200, scratchMb: 4_096 },
  concurrentRuns: 2,
});

const ALWAYS = {
  async scopeLimits() {
    return true;
  },
};
const NEVER = {
  async scopeLimits() {
    return false;
  },
};

/**
 * An ephemeral deployment was the only class of load on the machine with no
 * resource envelope, and both outages came from exactly there. Bindings say
 * what a run may reach; they never said what it may consume.
 */
describe('a run consumes only what the node allowed it', () => {
  test('the budget becomes limits the kernel enforces, not a request', async () => {
    const resolution = await resolveRunEnvelope({
      policy: POLICY,
      probe: ALWAYS,
      machineCpuCount: 12,
    });
    if (resolution.status !== 'bounded') throw new Error('the envelope is imposed');

    const wrapper = resolution.wrapper.join(' ');
    /* MemoryMax kills the run; the host keeps its memory. */
    expect(wrapper).toContain('MemoryMax=2048M');
    expect(wrapper).toContain('MemorySwapMax=0');
    expect(wrapper).toContain('CPUQuota=200%');
    /* Unprivileged: a user manager owns the slice, so no privilege is needed. */
    expect(wrapper).toContain('--user --scope');
    /* The transient unit goes away with the run, rather than accumulating. */
    expect(wrapper).toContain('--collect');

    const command = envelopedRunCommand({
      wrapper: resolution.wrapper,
      command: 'bun',
      args: ['test'],
    });
    /* `env XDG_RUNTIME_DIR=…` leads only where this shell lost the manager. */
    const chain = [command.command, ...command.args];
    expect(['systemd-run', 'env']).toContain(command.command);
    expect(chain).toContain('systemd-run');
    expect(command.args.at(-2)).toBe('bun');
    expect(command.args.at(-1)).toBe('test');
  });

  test('two runs cannot together hold more than the machine', async () => {
    /* 2 × 200% against a 3-core machine is more than the machine has. */
    const refused = await resolveRunEnvelope({
      policy: POLICY,
      probe: ALWAYS,
      machineCpuCount: 3,
    });
    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-machine',
    });
    expect(describeRunEnvelope(refused)).toContain('3 core(s)');

    /* On twelve cores the same policy fits. */
    expect(
      await resolveRunEnvelope({
        policy: POLICY,
        probe: ALWAYS,
        machineCpuCount: 12,
      }),
    ).toMatchObject({ status: 'bounded' });
  });

  test('whether a policy fits is decided against the machine, not the numbers', async () => {
    const policy = RunEnvelopePolicySchema.parse({
      budget: { memoryMb: 1_024, cpuPercent: 100, scratchMb: 1_024 },
      concurrentRuns: 2,
    });
    /*
     * The same policy is fine on two cores and not on one: the budget is in
     * systemd's per-core units, so the answer needs the core count. Deciding it
     * in the schema would have been deciding it without knowing.
     */
    const decide = (machineCpuCount: number) =>
      resolveRunEnvelope({
        policy,
        probe: ALWAYS,
        machineCpuCount,
      });
    expect(await decide(2)).toMatchObject({ status: 'bounded' });
    expect(await decide(1)).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-exceeds-machine',
    });
  });

  test('a node that cannot impose the envelope refuses rather than running anyway', async () => {
    const refused = await resolveRunEnvelope({
      policy: POLICY,
      probe: NEVER,
      machineCpuCount: 12,
    });
    expect(refused).toMatchObject({
      status: 'refused',
      reason: 'run-envelope-unenforceable',
    });
    /*
     * The defect this excludes: a machine where a run holds everything while a
     * policy file says it holds a budget.
     */
    expect(describeRunEnvelope(refused)).toContain('while claiming a budget');
  });

  test('what the envelope still does not hold is printed, not implied', async () => {
    const resolution = await resolveRunEnvelope({
      policy: POLICY,
      probe: ALWAYS,
      machineCpuCount: 12,
    });
    if (resolution.status !== 'bounded') throw new Error('the envelope is imposed');
    /* Disk is measured, not denied: a hard ceiling needs privileges a run lacks. */
    expect(describeRunEnvelope(resolution)).toContain('still unbounded');
    expect(resolution.unbounded.join(' ')).toContain('between two measurements');
  });

  test('the default probe answers about this machine without changing it', async () => {
    /* Either answer is correct here; the point is that it is a fact, not a flag. */
    expect(typeof (await createDefaultRunEnvelopeProbe().scopeLimits())).toBe('boolean');
  });
});

/**
 * The second outage: `/tmp` at 15 GiB of run debris took the root filesystem to
 * zero bytes free for every process on the machine. A run that overruns its
 * scratch stops itself instead.
 */
describe('a run that fills its scratch fails itself, not the machine', () => {
  test('a run past its ceiling refuses to continue, naming its own directory', async () => {
    const base = await tempRoot('devkit-run-envelope-');
    const scratch = await acquireRunScratch({
      prefix: 'lane',
      base,
      ceilingBytes: 64 * 1_024,
    });

    await writeFile(path.join(scratch.root, 'small'), 'x'.repeat(1_024));
    /* Under the ceiling nothing happens, which is most of what a run does. */
    await scratch.assertWithinCeiling();
    expect(await scratch.measure()).toBeGreaterThan(1_000);

    await writeFile(path.join(scratch.root, 'large'), 'x'.repeat(256 * 1_024));
    await expect(scratch.assertWithinCeiling()).rejects.toThrow(
      /run-scratch-ceiling-exceeded.*so the machine does not/s,
    );
    await scratch.release();
  });

  test('measuring counts the bytes under one root and nothing outside it', async () => {
    const base = await tempRoot('devkit-run-envelope-');
    await writeFile(path.join(base, 'inside'), 'x'.repeat(2_048));
    const outside = await tempRoot('devkit-run-envelope-other-');
    await writeFile(path.join(outside, 'elsewhere'), 'x'.repeat(64 * 1_024));

    const measured = await measureDirectoryBytes(base);
    expect(measured).toBeGreaterThanOrEqual(2_048);
    expect(measured).toBeLessThan(64 * 1_024);
  });
});

/**
 * The budget is the node's, on the same border as the kill timeout and the port
 * quarantine: a repository cannot know what else lives on the machine it is
 * about to run on.
 */
describe('the budget is node policy', () => {
  test('the policy lives beside the profile, and a profile carrying one is refused', () => {
    const profile = {
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'test-node',
      environment: 'production',
      stateRoot: '/var/lib/stitchdevkit/apps',
    };
    expect(HostAppsProfileSchema.safeParse(profile).success).toBe(true);
    expect(
      HostAppsProfileSchema.safeParse({ ...profile, runEnvelope: POLICY }).success,
    ).toBe(false);
  });

  nativeTest(
    'a run under the envelope gets `$HOME` and a braced variable as written',
    async () => {
      const wrapper = runEnvelopeCommand(
        { memoryMb: 256, cpuPercent: 100, scratchMb: 64 },
        { manager: 'system' },
      );
      const [head, ...rest] = wrapper;
      if (head === undefined) throw new Error('empty envelope');
      /* The word systemd would expand, spelled so no template reads it. */
      const braced = ['x$', '{HOME}y'].join('');
      const said = await requireProcess(
        [head, ...rest, '/usr/bin/printf', '%s|%s', '$HOME', braced],
        '/',
      );
      expect(said).toBe(`$HOME|${braced}`);
    },
  );

  test('the prefix is built from the budget, so it cannot drift from it', () => {
    expect(runEnvelopeCommand({ memoryMb: 512, cpuPercent: 75, scratchMb: 100 })).toEqual(
      [
        'systemd-run',
        '--user',
        '--scope',
        '--quiet',
        '--collect',
        '--expand-environment=no',
        '--property=MemoryMax=512M',
        '--property=MemorySwapMax=0',
        '--property=CPUQuota=75%',
        '--',
      ],
    );
  });
});

/**
 * The mechanism is called, not merely available.
 *
 * The 0.19.0 review found one systemic defect — more was claimed than executed
 * — so a budget the gate run does not actually read would be the same defect
 * in a new place. This stages a node root, points the gate's own resolver at
 * it, and asks what it decided.
 */
describe("the gate run reads this node's policy", () => {
  test('a declared envelope reaches the gate run', async () => {
    const profileFile = await stagedProfile(baseProfile);
    await writePolicy(profileFile, {
      budget: { memoryMb: 3_072, cpuPercent: 100, scratchMb: 2_048 },
      concurrentRuns: 2,
    });
    const resolved = await nodeRunEnvelope(profileFile);
    /*
     * Either verdict is a real one: on a machine without a user manager the
     * node cannot impose the scope and refuses, which is the whole point. What
     * is asserted is that the policy was read and decided upon rather than
     * ignored.
     */
    expect(resolved).not.toBeNull();
    if (resolved?.status === 'bounded') {
      expect(resolved.budget.scratchMb).toBe(2_048);
      expect(resolved.wrapper.join(' ')).toContain('MemoryMax=3072M');
    } else {
      expect(resolved?.reason).toMatch(/run-envelope-(unenforceable|exceeds-machine)/);
    }
  });

  test('runs register where the node says, not in its state root', async () => {
    const admissionRoot = await tempRoot('devkit-run-admissions-');
    /* A path under a regular file: no user, root included, can make it a directory. */
    const blocker = path.join(admissionRoot, 'not-a-directory');
    await writeFile(blocker, '');
    const unwritable = path.join(blocker, 'state');
    const envelope = {
      budget: { memoryMb: 1_024, cpuPercent: 100, scratchMb: 512 },
      concurrentRuns: 1,
    };
    const profileFile = await stagedProfile({ ...baseProfile, stateRoot: unwritable });
    await writePolicy(profileFile, { ...envelope, admissionRoot });
    const admitted = await nodeRunAdmission({
      label: 'test',
      profileFile,
      project: 'the-project',
    });
    expect(admitted?.status).toBe('admitted');
    expect(await Bun.file(runAdmissionsFile(admissionRoot)).exists()).toBe(true);
    if (admitted?.status === 'admitted') {
      /* Beside the admission: whom the place is for and the scope its processes run in. */
      const envelope = await nodeRunEnvelope(profileFile);
      expect(await readRunPlaceRecord(admissionRoot, admitted.admissionId)).toEqual(
        envelope?.status === 'bounded'
          ? {
              schema: 'run-place/v1',
              admissionId: admitted.admissionId,
              project: 'the-project',
              unit: expect.stringMatching(/^devkit-run-[0-9a-f]{12}\.scope$/),
              manager: envelope.manager,
            }
          : null,
      );
      await admitted.release();
      expect(await readRunPlaceRecord(admissionRoot, admitted.admissionId)).toBeNull();
    }
    /* Without it the state root is used, exactly as before. */
    const stateRooted = await stagedProfile({ ...baseProfile, stateRoot: unwritable });
    await writePolicy(stateRooted, envelope);
    await expect(
      nodeRunAdmission({ label: 'test', profileFile: stateRooted }),
    ).rejects.toThrow();
    expect(
      RunEnvelopePolicySchema.safeParse({
        budget: envelope.budget,
        concurrentRuns: envelope.concurrentRuns,
        admissionRoot: 'relative',
      }).success,
    ).toBe(false);
    expect(
      RunEnvelopePolicySchema.safeParse({
        budget: envelope.budget,
        concurrentRuns: envelope.concurrentRuns,
        admissionRoot: '/var/lib/runs',
      }).success,
    ).toBe(true);
  });

  test('settings that are not JSON are refused by name', async () => {
    const profileFile = await stagedProfile(baseProfile);
    await writeFile(
      path.join(path.dirname(profileFile), NODE_SETTINGS_FILE),
      '{"places":',
    );
    await expect(nodeRunEnvelope(profileFile)).rejects.toThrow(
      'node-settings-unreadable',
    );
  });

  test('a node that declares none gives runs none, and says so by absence', async () => {
    expect(await nodeRunEnvelope(await stagedProfile(baseProfile))).toBeNull();
  });

  test('a node with no profile at all is not a failure of the gate', async () => {
    expect(await nodeRunEnvelope(await stagedProfile(null))).toBeNull();
  });
});

describe('a run finds the user manager its environment lost', () => {
  const owned = (uid: number) => () => uid;

  test('a missing XDG_RUNTIME_DIR is restored from a directory this uid owns', () => {
    expect(
      userManagerPrefix('user', {
        runtimeDirectory: undefined,
        uid: 1000,
        ownerOf: owned(1000),
      }),
    ).toEqual(['env', 'XDG_RUNTIME_DIR=/run/user/1000']);
  });

  test('nothing is added when the variable is present, the manager is not the user one, or the directory is not ours', () => {
    expect(
      userManagerPrefix('user', {
        runtimeDirectory: '/run/user/1000',
        uid: 1000,
        ownerOf: owned(1000),
      }),
    ).toEqual([]);
    expect(
      userManagerPrefix('system', {
        runtimeDirectory: undefined,
        uid: 0,
        ownerOf: owned(0),
      }),
    ).toEqual([]);
    expect(
      userManagerPrefix('user', {
        runtimeDirectory: undefined,
        uid: 1000,
        ownerOf: owned(0),
      }),
    ).toEqual([]);
    expect(
      userManagerPrefix('user', {
        runtimeDirectory: undefined,
        uid: 1000,
        ownerOf: () => null,
      }),
    ).toEqual([]);
    expect(
      userManagerPrefix('user', { runtimeDirectory: undefined, uid: undefined }),
    ).toEqual([]);
  });
});

describe('a run placed in a system slice', () => {
  const placed: RunEnvelopePolicy = RunEnvelopePolicySchema.parse({
    ...POLICY,
    placement: { manager: 'system', slice: 'dev-workload.slice' },
  });

  test('systemd nests a slice by its dashes', () => {
    expect(sliceCgroupPath('dev-workload.slice')).toBe('dev.slice/dev-workload.slice');
    expect(sliceCgroupPath('system.slice')).toBe('system.slice');
  });

  test('root opens the scope in the named slice of the system manager', async () => {
    const resolution = await resolveRunEnvelope({
      policy: placed,
      probe: ALWAYS,
      machineCpuCount: 12,
      cgroup: '/dev.slice/dev-workload.slice/example-agent.service',
    });
    if (resolution.status !== 'bounded') throw new Error('the envelope is imposed');
    expect(resolution.manager).toBe('system');
    const wrapper = resolution.wrapper.join(' ');
    expect(wrapper).toContain('systemd-run --system --scope');
    expect(wrapper).toContain('--slice=dev-workload.slice');
    expect(wrapper).toContain('MemoryMax=2048M');
    expect(wrapper).not.toContain('--user');
  });

  test('a run started inside such a scope recognises it and opens no second one', async () => {
    const unit = 'devkit-run-0123456789ab.scope';
    const resolution = await resolveRunEnvelope({
      policy: placed,
      probe: NEVER,
      machineCpuCount: 12,
      cgroup: `/dev.slice/dev-workload.slice/${unit}`,
    });
    expect(resolution).toMatchObject({
      status: 'bounded',
      manager: 'system',
      unit,
      wrapper: [],
    });
  });

  test('any other cgroup is not a budget, and an unprivileged run cannot open one', async () => {
    for (const cgroup of [
      '/dev.slice/dev-workload.slice/example-agent.service',
      '/user.slice/user-1000.slice/devkit-run-0123456789ab.scope',
      '/dev.slice/dev-workload.slice/devkit-run-0123456789ab.scope/child',
      null,
    ])
      expect(heldRunScope(cgroup, 'dev-workload.slice')).toBeNull();
    expect(
      await resolveRunEnvelope({
        policy: placed,
        probe: NEVER,
        machineCpuCount: 12,
        cgroup: null,
      }),
    ).toMatchObject({ status: 'refused', reason: 'run-envelope-unenforceable' });
    expect(
      RunEnvelopePolicySchema.safeParse({
        ...POLICY,
        placement: { manager: 'system', slice: 'dev-workload' },
      }).success,
    ).toBe(false);
  });
});
