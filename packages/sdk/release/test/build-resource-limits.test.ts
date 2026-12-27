import { describe, expect, test } from 'bun:test';
import { runBuildResourceCommand } from '../src/build/build-resource-command.ts';
import {
  buildExecution,
  runLocalBuildResourceCheck,
} from '../src/build/build-resource-context.ts';
import { BuildResourcePolicySchema } from '../src/build/build-resource-contract.ts';
import { BuildResourceLimitsSchema } from '../src/build/build-resource-limits.ts';
import {
  buildAdmissionFloorMb,
  resolveBuildResourceLimits,
} from '../src/build/build-resource-policy.ts';
import { ReleaseCommandSchema } from '../src/contract/command-schema.ts';
import { resolveReleaseCommand } from '../src/contract/environment.ts';
import {
  STAGE_COMMAND_CEILING_MS,
  type StageOperatorInput,
} from '../src/engine/command.ts';

const policy = BuildResourcePolicySchema.parse({
  memoryMb: 6144,
  admitMemoryMb: 5700,
  servingMemoryMb: 1536,
  cpuPercent: 500,
  tasksMax: 1792,
  waitSeconds: 900,
  runSeconds: 3600,
  defaultClass: 'release',
  classes: {
    release: {
      memoryMb: 6144,
      cpuPercent: 500,
      tasksMax: 1792,
      slots: 1,
      allowedCpus: '0-3',
    },
  },
});

describe('command ceilings within one class reservation', () => {
  const baseline = policy.classes.release;
  if (!baseline) throw new Error('fixture class missing');
  test('absence preserves the class, slot and admission floor', () => {
    const resolved = resolveBuildResourceLimits(policy);
    expect(resolved.className).toBe('release');
    expect(resolved.resource).toBe(baseline);
    expect(buildAdmissionFloorMb(policy, resolved.resource)).toBe(7236);
    expect(
      ReleaseCommandSchema.parse({ executable: 'bun', args: [] }),
    ).not.toHaveProperty('buildResourceLimits');
  });

  test('memory narrows admission without modifying node policy or other resources', () => {
    const original = JSON.stringify(policy);
    const { className, resource } = resolveBuildResourceLimits(policy, 'release', {
      memoryMb: 4608,
    });
    expect(className).toBe('release');
    expect(resource).toEqual({
      memoryMb: 4608,
      cpuPercent: 500,
      tasksMax: 1792,
      slots: 1,
      allowedCpus: '0-3',
    });
    expect(buildAdmissionFloorMb(policy, resource)).toBe(6144);
    expect(
      buildAdmissionFloorMb(
        policy,
        resolveBuildResourceLimits(policy, undefined, { memoryMb: 256 }).resource,
      ),
    ).toBe(1792);
    expect(JSON.stringify(policy)).toBe(original);
  });

  test('CPU and tasks narrow independently and equal ceilings are legal', () => {
    expect(
      resolveBuildResourceLimits(policy, undefined, { cpuPercent: 25 }).resource,
    ).toEqual({ ...baseline, cpuPercent: 25 });
    expect(
      resolveBuildResourceLimits(policy, undefined, { tasksMax: 16 }).resource,
    ).toEqual({ ...baseline, tasksMax: 16 });
    expect(
      resolveBuildResourceLimits(policy, undefined, {
        memoryMb: 6144,
        cpuPercent: 500,
        tasksMax: 1792,
      }).resource,
    ).toEqual(baseline);
  });

  test('invalid, empty and authority-bearing inputs are refused', () => {
    for (const value of [
      {},
      { memoryMb: undefined },
      { memoryMb: 31 },
      { memoryMb: 32.5 },
      { cpuPercent: 0 },
      { cpuPercent: Infinity },
      { tasksMax: 7 },
      { memoryMb: 256, slots: 2 },
      { memoryMb: 256, allowedCpus: '0' },
    ]) {
      expect(BuildResourceLimitsSchema.safeParse(value).success).toBeFalse();
    }
    expect(() =>
      resolveBuildResourceLimits(policy, 'missing', { memoryMb: 256 }),
    ).toThrow('build-resource-class-not-declared');
    for (const limits of [{ memoryMb: 6145 }, { cpuPercent: 501 }, { tasksMax: 1793 }]) {
      expect(() => resolveBuildResourceLimits(policy, undefined, limits)).toThrow(
        'build-resource-limit-exceeds-class',
      );
    }
    expect(() => resolveBuildResourceLimits(policy, undefined, {})).toThrow(
      'build-resource-limits-empty',
    );
  });

  test('public serialization and command resolution retain limits', () => {
    const declared = ReleaseCommandSchema.parse(
      JSON.parse(
        JSON.stringify({
          executable: 'bun',
          args: ['run', 'check'],
          cwd: 'package',
          buildResourceClass: 'release',
          buildResourceLimits: { memoryMb: 256, tasksMax: 32 },
        }),
      ),
    );
    expect(resolveReleaseCommand('/candidate', declared)).toEqual({
      command: 'bun',
      args: ['run', 'check'],
      cwd: '/candidate/package',
      buildResourceClass: 'release',
      buildResourceLimits: { memoryMb: 256, tasksMax: 32 },
    });
  });

  test('explicit limits cannot silently bypass missing policy or internal command paths', async () => {
    let executions = 0;
    const execute = async () => {
      executions++;
    };
    const input = {
      command: 'bun',
      args: [],
      cwd: '.',
      buildResourceLimits: { memoryMb: 256 },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    } satisfies StageOperatorInput;
    await expect(runBuildResourceCommand(input, execute)).rejects.toThrow(
      'requires-enforcement-context',
    );
    await buildExecution.run(
      { policy: null, stateRoot: '', assertNotCancelled: async () => {} },
      async () => {
        await expect(runBuildResourceCommand(input, execute)).rejects.toThrow(
          'requires-node-policy',
        );
        await runBuildResourceCommand(
          { ...input, buildResourceLimits: undefined },
          execute,
        );
      },
    );
    await buildExecution.run(
      { policy, stateRoot: '', assertNotCancelled: async () => {} },
      async () => {
        await expect(
          runBuildResourceCommand(
            {
              ...input,
              pathPolicy: 'bounded-system',
            },
            execute,
          ),
        ).rejects.toThrow('requires-enforcement-context');
      },
    );
    expect(executions).toBe(1);
    await runLocalBuildResourceCheck(() => runBuildResourceCommand(input, execute));
    expect(executions).toBe(2);
  });
});

/*
 * A bound is held by a transient systemd scope inside a cgroup. A host without one cannot hold it,
 * and a command that asks for a bound is refused for that reason, whether or not the node declares a
 * policy: naming the missing policy first sent an operator to write a file the platform then refused.
 */
describe('a build command on a host that cannot hold a bound', () => {
  const asked = {
    command: 'bun',
    args: [],
    cwd: '.',
    buildResourceLimits: { memoryMb: 512 },
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  } satisfies StageOperatorInput;
  const unasked = { ...asked, buildResourceLimits: undefined };

  async function onDarwin(
    nodePolicy: typeof policy | null,
    command: StageOperatorInput,
  ): Promise<{ ran: boolean; refusal: string | null }> {
    let ran = false;
    let refusal: string | null = null;
    await buildExecution.run(
      {
        policy: nodePolicy,
        stateRoot: '',
        assertNotCancelled: async () => {},
        platform: 'darwin',
      },
      async () => {
        await runBuildResourceCommand(command, async () => {
          ran = true;
        }).catch((error: unknown) => {
          refusal = error instanceof Error ? error.message : String(error);
        });
      },
    );
    return { ran, refusal };
  }

  test('is refused for the platform with no node policy, and with one', async () => {
    expect(await onDarwin(null, asked)).toEqual({
      ran: false,
      refusal: 'build-resource-enforcement-unsupported-platform',
    });
    expect(await onDarwin(policy, asked)).toEqual({
      ran: false,
      refusal: 'build-resource-enforcement-unsupported-platform',
    });
  });

  test('is refused for a class too, and for any command once the node declares a policy', async () => {
    expect(await onDarwin(null, { ...unasked, buildResourceClass: 'release' })).toEqual({
      ran: false,
      refusal: 'build-resource-enforcement-unsupported-platform',
    });
    expect(await onDarwin(policy, unasked)).toEqual({
      ran: false,
      refusal: 'build-resource-enforcement-unsupported-platform',
    });
  });

  test('runs a command that asks for nothing on a node that declares nothing', async () => {
    expect(await onDarwin(null, unasked)).toEqual({ ran: true, refusal: null });
  });

  test('on Linux the same asks still name the policy that is missing', async () => {
    const onLinux = async (command: StageOperatorInput): Promise<string | null> => {
      let refusal: string | null = null;
      await buildExecution.run(
        {
          policy: null,
          stateRoot: '',
          assertNotCancelled: async () => {},
          platform: 'linux',
        },
        async () => {
          await runBuildResourceCommand(command, async () => {}).catch(
            (error: unknown) => {
              refusal = error instanceof Error ? error.message : String(error);
            },
          );
        },
      );
      return refusal;
    };
    expect(await onLinux(asked)).toBe('build-resource-limits-requires-node-policy');
    expect(await onLinux({ ...unasked, buildResourceClass: 'release' })).toBe(
      'build-resource-class-requires-node-policy',
    );
  });
});
