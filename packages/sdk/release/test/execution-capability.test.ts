import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  artifactTargetMismatch,
  computeArtifactIdentity,
} from '../src/artifact/hermetic-artifact.ts';
import {
  BUILD_RESOURCE_POLICY_FILE,
  BuildResourcePolicySchema,
} from '../src/build/build-resource-policy.ts';
import type { ReleaseCommand } from '../src/contract/command-schema.ts';
import type { ReleaseProject } from '../src/contract/project.ts';
import { assertAnchoredCopySupported } from '../src/engine/stages/prepare-tree.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { explainReleaseProject } from '../src/release/project-explain.ts';
import {
  assertExecutionModelSupported,
  describeExecutionCapability,
  describeNodeExecutionCapability,
  type ExecutionCapability,
  ExecutionCapabilitySchema,
  type ExecutionHost,
  launcherToolGaps,
  NodeExecutionCapabilitySchema,
  readExecutionCapability,
  readNodeExecutionCapability,
} from '../src/system/execution-capability.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * A host answers, before anything is written, which ways of releasing it can carry. The answer is a
 * function of facts it is given, so the Darwin answer is asked of a Linux machine here, and each
 * refusal carries the code the engine itself refuses with.
 */

const LINUX: ExecutionHost = {
  platform: 'linux',
  arch: 'x64',
  runtimeVersion: 'bun-1.4.2',
};
const DARWIN: ExecutionHost = {
  platform: 'darwin',
  arch: 'arm64',
  runtimeVersion: 'bun-1.4.2',
};
const BOUND = { memoryMb: 512 };

interface Shape {
  supervisor?: 'systemd' | 'launchd';
  buildMode?: 'portable-artifact' | 'build-in-place';
  /** Limits on the install command, the way a managed application's defaults declare them. */
  installLimits?: boolean;
  /** A gate that reads the database, with or without a bound of its own. */
  databaseGate?: 'bounded' | 'unbounded';
}

async function projectOf(shape: Shape = {}): Promise<ReleaseProject> {
  const fixture = await createReleaseFixture();
  const install: ReleaseCommand = {
    ...fixture.project.commands.install,
    ...(shape.installLimits ? { buildResourceLimits: BOUND } : {}),
  };
  const defined = boundReleaseProject({
    ...fixture.project,
    buildMode: shape.buildMode ?? 'portable-artifact',
    commands: { ...fixture.project.commands, install },
    ...(shape.databaseGate
      ? {
          componentCommands: {
            gates: {
              'data-gate': {
                executable: 'bun',
                args: ['-e', ''],
                phase: 'validate',
                dependsOn: [],
                reads: ['database'],
                ...(shape.databaseGate === 'bounded'
                  ? { buildResourceLimits: BOUND }
                  : {}),
              },
            },
            builds: {
              'fixture-build': { executable: 'bun', args: ['scripts/build.ts'] },
            },
          },
        }
      : {}),
  });
  /* Only the supervisor's name matters to the capability; its mechanics are not asked. */
  const supervisorId = shape.supervisor ?? 'systemd';
  return defined.processSupervisor.id === supervisorId
    ? defined
    : {
        ...defined,
        processSupervisor: { ...defined.processSupervisor, id: supervisorId },
      };
}

function ask(
  project: ReleaseProject,
  host: ExecutionHost,
  nodeBuildPolicy: boolean,
  artifact?: Parameters<typeof describeExecutionCapability>[0]['artifact'],
): ExecutionCapability {
  const capability = describeExecutionCapability({
    project,
    host,
    nodeBuildPolicy,
    artifact,
  });
  /* Whatever is described is also a document the schema accepts. */
  return ExecutionCapabilitySchema.parse(capability);
}

describe('a Linux node with a build policy', () => {
  test('holds a build in a cgroup, bounds its wall time and leaves scratch growth unbounded', async () => {
    const capability = ask(await projectOf({ installLimits: true }), LINUX, true);
    expect(capability.nodeBuildPolicy).toBe('declared');
    expect(capability.sourceBuild).toEqual({
      status: 'supported',
      bounds: {
        memory: 'enforced',
        cpu: 'enforced',
        processTree: 'enforced',
        scratch: 'unavailable',
        wallTime: 'enforced',
      },
    });
    expect(capability.artifactDelivery).toEqual({ status: 'supported' });
  });

  test('says which supervisor holds the deployed process, and how firmly', async () => {
    const systemd = ask(await projectOf({ supervisor: 'systemd' }), LINUX, true);
    expect(systemd.supervisor).toBe('systemd');
    expect(systemd.runtime).toEqual({
      memory: 'enforced',
      cpu: 'enforced',
      processTree: 'enforced',
    });
    const darwin = ask(await projectOf({ supervisor: 'systemd' }), DARWIN, false);
    expect(darwin.runtime).toEqual({
      memory: 'unavailable',
      cpu: 'unavailable',
      processTree: 'unavailable',
    });
  });
});

describe('a Linux node with no build policy', () => {
  test('refuses a source build that asks for limits, and still carries an artifact', async () => {
    const capability = ask(await projectOf({ installLimits: true }), LINUX, false);
    expect(capability.nodeBuildPolicy).toBe('not-configured');
    expect(capability.sourceBuild).toMatchObject({
      status: 'refused',
      refusal: 'build-resource-limits-requires-node-policy',
    });
    expect(capability.artifactDelivery).toEqual({ status: 'supported' });
  });

  test('runs a source build that asks for nothing, unbounded but for the engine deadline', async () => {
    const capability = ask(await projectOf(), LINUX, false);
    expect(capability.sourceBuild).toEqual({
      status: 'supported',
      bounds: {
        memory: 'unavailable',
        cpu: 'unavailable',
        processTree: 'unavailable',
        scratch: 'unavailable',
        wallTime: 'watched',
      },
    });
  });
});

describe('a Darwin host', () => {
  test('refuses a source build that asks for limits for the platform, with or without a node policy', async () => {
    const project = await projectOf({ installLimits: true });
    for (const policy of [false, true]) {
      expect(ask(project, DARWIN, policy).sourceBuild).toMatchObject({
        status: 'refused',
        refusal: 'build-resource-enforcement-unsupported-platform',
      });
    }
  });

  test('takes an artifact: the launcher asks for tools every macOS holds, not for a Linux', async () => {
    expect(
      ask(await projectOf({ supervisor: 'launchd' }), DARWIN, false).artifactDelivery,
    ).toEqual({
      status: 'supported',
    });
  });

  test('refuses every command of a node that declares a policy, bounded or not', async () => {
    const capability = ask(await projectOf(), DARWIN, true);
    expect(capability.sourceBuild).toMatchObject({
      status: 'refused',
      refusal: 'build-resource-enforcement-unsupported-platform',
    });
  });

  test('builds from source what asks for nothing, with no bound but the engine deadline', async () => {
    const capability = ask(await projectOf(), DARWIN, false);
    expect(capability.sourceBuild).toMatchObject({
      status: 'supported',
      bounds: { memory: 'unavailable', wallTime: 'watched' },
    });
  });

  test('has no systemd, so a project supervised by it cannot be delivered here', async () => {
    const capability = ask(await projectOf({ supervisor: 'systemd' }), DARWIN, false);
    expect(capability.artifactDelivery).toMatchObject({
      status: 'refused',
      refusal: 'supervisor-unsupported-on-platform',
    });
    expect(capability.runtime).toEqual({
      memory: 'unavailable',
      cpu: 'unavailable',
      processTree: 'unavailable',
    });
  });
});

describe('the tools the launcher that takes an artifact needs', () => {
  const has =
    (...tools: string[]) =>
    (tool: string) =>
      tools.includes(tool);

  test('are the GNU ones on Linux, and shasum and perl on a userland that has no GNU ones', () => {
    expect(launcherToolGaps(has('bash', 'sha256sum', 'flock', 'systemd-run'))).toEqual(
      [],
    );
    expect(launcherToolGaps(has('bash', 'shasum', 'perl', 'nohup', 'nice'))).toEqual([]);
  });

  test('each missing job is named by the tools that could do it', () => {
    expect(launcherToolGaps(has('bash', 'shasum', 'nohup', 'nice'))).toEqual([
      'flock or perl',
    ]);
    expect(launcherToolGaps(has('bash', 'perl', 'flock'))).toEqual([
      'sha256sum or shasum',
      'systemd-run, or nohup and nice',
    ]);
    expect(launcherToolGaps(has())).toHaveLength(4);
  });

  test('a host that lacks one cannot take an artifact, and the refusal says which', async () => {
    const capability = describeExecutionCapability({
      project: await projectOf({ supervisor: 'launchd' }),
      host: DARWIN,
      nodeBuildPolicy: false,
      missingLauncherTools: launcherToolGaps(has('bash', 'shasum', 'nohup', 'nice')),
    });
    expect(capability.artifactDelivery).toEqual({
      status: 'refused',
      refusal: 'launcher-tools-missing',
      detail:
        'the launcher that takes an artifact on this host needs flock or perl, which this host lacks',
    });
  });
});

describe('what the receiver still runs of an artifact delivery', () => {
  test('a gate that reads the database and asks for a bound needs the policy that holds it', async () => {
    const bounded = ask(await projectOf({ databaseGate: 'bounded' }), LINUX, false);
    expect(bounded.artifactDelivery).toMatchObject({
      status: 'refused',
      refusal: 'build-resource-limits-requires-node-policy',
    });
    expect(
      bounded.artifactDelivery.status === 'refused' && bounded.artifactDelivery.detail,
    ).toContain('the receiver still runs the gates that read the database');
    /* The same gate under a node policy, and one that asks for nothing, are carried. */
    expect(
      ask(await projectOf({ databaseGate: 'bounded' }), LINUX, true).artifactDelivery,
    ).toEqual({ status: 'supported' });
    expect(
      ask(await projectOf({ databaseGate: 'unbounded' }), LINUX, false).artifactDelivery,
    ).toEqual({ status: 'supported' });
  });
});

describe('what an artifact must match', () => {
  test('a project that builds in place cannot be delivered as an artifact', async () => {
    const capability = ask(await projectOf({ buildMode: 'build-in-place' }), LINUX, true);
    expect(capability.artifactDelivery).toMatchObject({
      status: 'refused',
      refusal: 'artifact-channel-requires-portable-build',
    });
  });

  test('an artifact made for another machine is refused with the same words as the receiver uses', async () => {
    const release = computeReleaseIdentity({
      sha: 'a'.repeat(40),
      buildInputFingerprints: {},
    });
    const forArm = computeArtifactIdentity({
      release,
      platform: 'linux',
      arch: 'arm64',
      runtimeVersion: 'bun-1.4.2',
    });
    const project = await projectOf();
    const capability = ask(project, LINUX, false, forArm);
    const mismatch = artifactTargetMismatch(forArm, LINUX);
    expect(mismatch).toBe(
      'artifact is linux/arm64 on bun-1.4.2; this node is linux/x64 on bun-1.4.2',
    );
    expect(capability.artifactDelivery).toEqual({
      status: 'refused',
      refusal: 'platform-mismatch',
      detail: mismatch ?? '',
    });
    /* The same artifact on the machine it was made for is carried. */
    const forX64 = computeArtifactIdentity({
      release,
      platform: 'linux',
      arch: 'x64',
      runtimeVersion: 'bun-1.4.2',
    });
    expect(ask(project, LINUX, false, forX64).artifactDelivery).toEqual({
      status: 'supported',
    });
  });
});

describe('refusing before a write', () => {
  test('names the code the engine refuses with, then the reason', async () => {
    const capability = ask(
      await projectOf({ installLimits: true, supervisor: 'launchd' }),
      DARWIN,
      false,
    );
    expect(() => assertExecutionModelSupported(capability, 'sourceBuild')).toThrow(
      /^build-resource-enforcement-unsupported-platform: darwin has no cgroup resource manager/,
    );
    expect(() =>
      assertExecutionModelSupported(capability, 'artifactDelivery'),
    ).not.toThrow();
    const linux = ask(await projectOf({ installLimits: true }), LINUX, true);
    expect(() => assertExecutionModelSupported(linux, 'sourceBuild')).not.toThrow();
    expect(() => assertExecutionModelSupported(linux, 'artifactDelivery')).not.toThrow();
  });
});

describe('reading the capability of this host', () => {
  async function profileWith(policy: boolean): Promise<string> {
    const root = await tempRoot('execution-capability-');
    const profile = path.join(root, 'profile.json');
    await mkdir(root, { recursive: true });
    if (policy)
      await writeFile(
        path.join(root, BUILD_RESOURCE_POLICY_FILE),
        JSON.stringify(
          BuildResourcePolicySchema.parse({
            memoryMb: 512,
            servingMemoryMb: 512,
            cpuPercent: 100,
            tasksMax: 32,
            waitSeconds: 1,
            runSeconds: 1,
            defaultClass: 'small',
            classes: {
              small: { memoryMb: 512, cpuPercent: 100, tasksMax: 32, slots: 1 },
            },
          }),
        ),
      );
    return profile;
  }

  test('the policy next to the node profile is what declares it', async () => {
    const project = await projectOf({ installLimits: true });
    const declared = await readExecutionCapability({
      project,
      profileFile: await profileWith(true),
      host: LINUX,
    });
    expect(declared.nodeBuildPolicy).toBe('declared');
    expect(declared.sourceBuild.status).toBe('supported');
    const absent = await readExecutionCapability({
      project,
      profileFile: await profileWith(false),
      host: LINUX,
    });
    expect(absent.nodeBuildPolicy).toBe('not-configured');
    expect(absent.sourceBuild).toMatchObject({
      refusal: 'build-resource-limits-requires-node-policy',
    });
  });

  test('is printed with the project and leaves every key of the project where it was', async () => {
    const project = await projectOf({ installLimits: true });
    const capability = ask(project, DARWIN, false);
    const plain = JSON.parse(explainReleaseProject(project));
    const explained = JSON.parse(explainReleaseProject(project, capability));
    expect(explained.executionCapability).toEqual(capability);
    const { executionCapability: _capability, ...rest } = explained;
    expect(rest).toEqual(plain);
  });
});

describe('what a host carries beyond the two ways in', () => {
  test('a detached release needs a service manager, judged by the tool and not the platform name', async () => {
    const project = await projectOf();
    const on = (host: ExecutionHost, manager?: boolean) =>
      describeExecutionCapability({
        project,
        host,
        nodeBuildPolicy: false,
        ...(manager === undefined ? {} : { detachedReleaseManager: manager }),
      }).detachedDelivery;
    expect(on(LINUX)).toEqual({ status: 'supported' });
    expect(on(DARWIN)).toMatchObject({
      status: 'refused',
      refusal: 'release-detach-unsupported',
    });
    /* A Linux container without systemd is refused the same way; a host with one is not. */
    expect(on(LINUX, false)).toMatchObject({ refusal: 'release-detach-unsupported' });
    expect(on(DARWIN, true)).toEqual({ status: 'supported' });
    /* The code is the one the shipped launcher refuses with. */
    expect(
      await Bun.file(
        path.join(import.meta.dir, '../src/artifact/release-launcher.sh'),
      ).text(),
    ).toContain('echo "release-detach-unsupported: ');
  });

  test('copying a reused output is refused with the engine’s own words where /proc is absent', async () => {
    const project = await projectOf();
    const darwin = describeExecutionCapability({
      project,
      host: DARWIN,
      nodeBuildPolicy: false,
    });
    expect(
      describeExecutionCapability({ project, host: LINUX, nodeBuildPolicy: false })
        .reusedOutputCopy,
    ).toEqual({ status: 'supported' });
    if (darwin.reusedOutputCopy.status !== 'refused')
      throw new Error('darwin must refuse');
    expect(() => assertAnchoredCopySupported('darwin')).toThrow(
      `${darwin.reusedOutputCopy.refusal}: ${darwin.reusedOutputCopy.detail}`,
    );
    expect(() => assertAnchoredCopySupported('linux')).not.toThrow();
  });

  test('names what the platform holds more weakly, and nothing on Linux', async () => {
    const project = await projectOf();
    expect(
      describeExecutionCapability({ project, host: LINUX, nodeBuildPolicy: false })
        .boundaries,
    ).toEqual([]);
    const darwin = describeExecutionCapability({
      project,
      host: DARWIN,
      nodeBuildPolicy: false,
    });
    expect(darwin.boundaries.map((boundary) => boundary.id)).toEqual([
      'durable-write-reaches-drive-cache',
      'route-log-writer-unresolved',
    ]);
    expect(ExecutionCapabilitySchema.parse(darwin)).toEqual(darwin);
  });
});

describe('what a node states about itself when no project asks', () => {
  test('a Linux node with a build policy holds the bounds, and a Darwin node says what it lacks', () => {
    const linux = describeNodeExecutionCapability({ host: LINUX, nodeBuildPolicy: true });
    expect(NodeExecutionCapabilitySchema.parse(linux)).toMatchObject({
      nodeBuildPolicy: 'declared',
      runtimeBySupervisor: {
        systemd: { memory: 'enforced' },
      },
      sourceBuildBounds: { memory: 'enforced' },
      detachedDelivery: { status: 'supported' },
      boundaries: [],
    });
    const darwin = describeNodeExecutionCapability({
      host: DARWIN,
      nodeBuildPolicy: false,
      missingLauncherTools: ['flock or perl'],
      detachedReleaseManager: false,
    });
    expect(darwin).toMatchObject({
      nodeBuildPolicy: 'not-configured',
      launcherToolGaps: ['flock or perl'],
      runtimeBySupervisor: { systemd: { memory: 'unavailable' } },
      detachedDelivery: { status: 'refused', refusal: 'release-detach-unsupported' },
    });
    expect(darwin.boundaries.map((boundary) => boundary.id)).toContain(
      'durable-write-reaches-drive-cache',
    );
  });

  test('the answer is what the node reads of itself, with the policy file it names', async () => {
    const root = await tempRoot('node-capability-');
    const profileFile = path.join(root, 'profile.json');
    expect(
      (await readNodeExecutionCapability({ profileFile, host: LINUX })).nodeBuildPolicy,
    ).toBe('not-configured');
    await mkdir(root, { recursive: true });
    await writeFile(
      path.join(root, BUILD_RESOURCE_POLICY_FILE),
      JSON.stringify(
        BuildResourcePolicySchema.parse({
          memoryMb: 512,
          servingMemoryMb: 512,
          cpuPercent: 100,
          tasksMax: 32,
          waitSeconds: 1,
          runSeconds: 1,
          defaultClass: 'small',
          classes: { small: { memoryMb: 512, cpuPercent: 100, tasksMax: 32, slots: 1 } },
        }),
      ),
    );
    expect(
      (await readNodeExecutionCapability({ profileFile, host: LINUX })).nodeBuildPolicy,
    ).toBe('declared');
  });
});
