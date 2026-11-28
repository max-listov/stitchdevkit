import { z } from 'zod';
import {
  type ArtifactIdentity,
  artifactTargetMismatch,
} from '../artifact/hermetic-artifact.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import {
  BUILD_ENFORCEMENT_PLATFORM,
  type BuildResourceRefusal,
  buildResourceEnforcementRefusal,
} from '../build/build-resource-enforcement.ts';
import { readBuildResourcePolicy } from '../build/build-resource-policy.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { anchoredCopyRefusal } from '../engine/stages/prepare-tree.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';

/**
 * How firmly a host holds one boundary of the work it runs.
 *
 * `enforced`: the operating system's resource manager holds it and stops the work at the line.
 * `watched`: the engine or the supervisor looks and acts afterwards, so a process can exceed the
 * number in between. `unavailable`: nothing on this host holds or watches it. A boundary that
 * cannot be held is reported, never written off as met.
 */
const ResourceEnforcementSchema = z.enum(['enforced', 'watched', 'unavailable']);

const RuntimeBoundsSchema = z.strictObject({
  memory: ResourceEnforcementSchema,
  cpu: ResourceEnforcementSchema,
  processTree: ResourceEnforcementSchema,
});

const BuildBoundsSchema = RuntimeBoundsSchema.extend({
  scratch: ResourceEnforcementSchema,
  wallTime: ResourceEnforcementSchema,
});

const RefusedSchema = z.strictObject({
  status: z.literal('refused'),
  /** The code the engine itself refuses with, so the answer before a write is the answer after it. */
  refusal: z.string().min(1),
  detail: z.string().min(1),
});

/**
 * What one host can carry of a release, asked before anything is written.
 *
 * Two ways reach a running release. A source build runs the project's install, generate, build and
 * gates here, under the node's resource policy. An artifact delivery runs none of them: the bytes
 * were built and gated by a producer, and this host verifies and activates them. Each is either
 * supported or refused for one named reason, and the deployed process has the bounds its
 * supervisor holds either way.
 */
export const ExecutionCapabilitySchema = z.strictObject({
  schema: z.literal('execution-capability/v1'),
  host: z.strictObject({
    platform: z.string().min(1),
    arch: z.string().min(1),
    runtimeVersion: z.string().min(1),
  }),
  supervisor: z.string().min(1),
  /** Whether the node declares the policy that sizes and holds a build. */
  nodeBuildPolicy: z.enum(['declared', 'not-configured']),
  /** What the supervisor holds for the deployed process, whichever way the release arrived. */
  runtime: RuntimeBoundsSchema,
  sourceBuild: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('supported'), bounds: BuildBoundsSchema }),
    RefusedSchema,
  ]),
  artifactDelivery: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('supported') }),
    RefusedSchema,
  ]),
  /**
   * A release that outlives the connection that started it (`--detach`): a service manager has to
   * own it, and without one the launcher refuses it before the invocation is accepted.
   */
  detachedDelivery: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('supported') }),
    RefusedSchema,
  ]),
  /** A plan that reuses an unchanged component's output copies it; where that cannot be done safely it is refused. */
  reusedOutputCopy: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('supported') }),
    RefusedSchema,
  ]),
  /**
   * What this host holds more weakly than a Linux node, while nothing is refused for it: each is a
   * property the engine keeps elsewhere and cannot keep here, named so nobody reads it as kept.
   */
  boundaries: z.array(
    z.strictObject({ id: z.string().min(1), detail: z.string().min(1) }),
  ),
});
export type ExecutionCapability = z.infer<typeof ExecutionCapabilitySchema>;

/**
 * What a node answers about itself when no project is asking.
 *
 * `ExecutionCapability` is what a host can do for one project: the supervisor, the build mode and the
 * commands are the project's. A node reached over Wire does not know which project is asking, so it
 * states the half that is the host's own — the platform, whether a build policy is declared, what
 * owns a detached release, what the reused-output copy and the durable write guarantee — and the
 * bounds each supervisor would hold here. A reader joins it with the project's own `explain`.
 */
export const NodeExecutionCapabilitySchema = z.strictObject({
  schema: z.literal('node-execution-capability/v1'),
  host: ExecutionCapabilitySchema.shape.host,
  nodeBuildPolicy: ExecutionCapabilitySchema.shape.nodeBuildPolicy,
  launcherToolGaps: z.array(z.string().min(1)),
  runtimeBySupervisor: z.strictObject({
    systemd: RuntimeBoundsSchema,
    pm2: RuntimeBoundsSchema,
  }),
  sourceBuildBounds: BuildBoundsSchema,
  detachedDelivery: ExecutionCapabilitySchema.shape.detachedDelivery,
  reusedOutputCopy: ExecutionCapabilitySchema.shape.reusedOutputCopy,
  boundaries: ExecutionCapabilitySchema.shape.boundaries,
});
export type NodeExecutionCapability = z.infer<typeof NodeExecutionCapabilitySchema>;

export interface ExecutionHost {
  platform: NodeJS.Platform;
  arch: string;
  runtimeVersion: string;
}

/** The host this process runs on, named as an artifact names the machine it was made for. */
function currentExecutionHost(): ExecutionHost {
  return {
    platform: process.platform,
    arch: process.arch,
    runtimeVersion: `bun-${Bun.version}`,
  };
}

type RuntimeBounds = z.infer<typeof RuntimeBoundsSchema>;
type BuildBounds = z.infer<typeof BuildBoundsSchema>;

const NO_RUNTIME_BOUNDS: RuntimeBounds = {
  memory: 'unavailable',
  cpu: 'unavailable',
  processTree: 'unavailable',
};

/**
 * What the supervisor holds for the process it runs.
 *
 * A systemd unit sets MemoryMax, CPUQuota and TasksMax and kills its whole control group. PM2 has a
 * restart policy on resident memory, which looks and then restarts, and no CPU or process-tree
 * bound at all. A supervisor that cannot run on this platform holds nothing here.
 */
function runtimeBounds(supervisor: string, platform: NodeJS.Platform): RuntimeBounds {
  if (supervisor === 'systemd' && platform === BUILD_ENFORCEMENT_PLATFORM)
    return { memory: 'enforced', cpu: 'enforced', processTree: 'enforced' };
  if (supervisor === 'pm2')
    return { memory: 'watched', cpu: 'unavailable', processTree: 'unavailable' };
  return NO_RUNTIME_BOUNDS;
}

/** The commands the node runs to produce a release from source. */
function sourceBuildCommands(project: ReleaseProject): ReleaseCommand[] {
  const { install, generate, build, gates } = project.commands;
  return [
    install,
    ...(generate ? [generate] : []),
    gates,
    build,
    ...Object.values(project.componentCommands?.gates ?? {}),
    ...Object.values(project.componentCommands?.builds ?? {}),
  ];
}

/** The gates that read the database run on the receiver whichever way the release arrived. */
function databaseGateCommands(project: ReleaseProject): ReleaseCommand[] {
  return Object.values(project.componentCommands?.gates ?? {}).filter((gate) =>
    gate.reads?.includes('database'),
  );
}

function enforcementRefusal(
  commands: readonly ReleaseCommand[],
  host: ExecutionHost,
  nodePolicy: boolean,
): BuildResourceRefusal | null {
  for (const command of commands) {
    const refusal = buildResourceEnforcementRefusal({
      platform: host.platform,
      nodePolicy,
      limits: command.buildResourceLimits !== undefined,
      resourceClass: command.buildResourceClass !== undefined,
    });
    if (refusal) return refusal;
  }
  return null;
}

/**
 * What the shell launcher that takes an artifact needs of its host, as the tools that can do each job.
 *
 * GNU util-linux and coreutils do them on Linux; shasum and perl do them wherever those are installed,
 * which includes every macOS. The launcher asks the host which it has and runs the same script either
 * way, so a host is judged by the tools it holds and never by the name of its operating system.
 */
const LAUNCHER_NEEDS: ReadonlyArray<{
  need: string;
  met: (has: (tool: string) => boolean) => boolean;
}> = [
  { need: 'bash', met: (has) => has('bash') },
  { need: 'sha256sum or shasum', met: (has) => has('sha256sum') || has('shasum') },
  { need: 'flock or perl', met: (has) => has('flock') || has('perl') },
  {
    need: 'systemd-run, or nohup and nice',
    met: (has) => has('systemd-run') || (has('nohup') && has('nice')),
  },
];

/** What the launcher needs that `has` does not find on the host, named as the tools that would do. */
export function launcherToolGaps(has: (tool: string) => boolean): string[] {
  return LAUNCHER_NEEDS.filter((entry) => !entry.met(has)).map((entry) => entry.need);
}

const REFUSAL_DETAIL: Record<BuildResourceRefusal, (host: ExecutionHost) => string> = {
  'build-resource-enforcement-unsupported-platform': (host) =>
    `${host.platform} has no cgroup resource manager, so the memory, CPU and process-tree bounds the node holds a build to cannot be held here; the bounds are not dropped`,
  'build-resource-limits-requires-node-policy': () =>
    'a command declares build resource limits and this node declares no build resource policy to hold them',
  'build-resource-class-requires-node-policy': () =>
    'a command names a build resource class and this node declares no build resource policy to resolve it',
};

/** A node with a build policy on Linux: the cgroup holds the work, and no disk ceiling exists. */
const SCOPE_HELD: BuildBounds = {
  memory: 'enforced',
  cpu: 'enforced',
  processTree: 'enforced',
  scratch: 'unavailable',
  wallTime: 'enforced',
};

/** No policy to hold a build: nothing bounds it but the engine's own deadline on each command. */
const UNBOUNDED: BuildBounds = {
  memory: 'unavailable',
  cpu: 'unavailable',
  processTree: 'unavailable',
  scratch: 'unavailable',
  wallTime: 'watched',
};

/**
 * The capability of a host for a project, as a pure function of facts it is given.
 *
 * Nothing here reads the machine, so the same question can be asked of a platform the caller is
 * not on, and a test of the Darwin answer runs on Linux. `readExecutionCapability` gathers the
 * facts of this one.
 */
export function describeExecutionCapability(input: {
  project: ReleaseProject;
  host: ExecutionHost;
  nodeBuildPolicy: boolean;
  /** What the launcher needs and the host lacks, from `launcherToolGaps`; none by default. */
  missingLauncherTools?: readonly string[] | undefined;
  /** The artifact about to be delivered, when one is in hand; its target is judged against the host. */
  artifact?: ArtifactIdentity | undefined;
  /** Whether the host has `systemd-run` to own a detached release; by default, a Linux host does. */
  detachedReleaseManager?: boolean | undefined;
}): ExecutionCapability {
  const { project, host } = input;
  const supervisor = project.processSupervisor.id;
  const sourceRefusal = enforcementRefusal(
    sourceBuildCommands(project),
    host,
    input.nodeBuildPolicy,
  );
  const sourceBuild: ExecutionCapability['sourceBuild'] = sourceRefusal
    ? {
        status: 'refused',
        refusal: sourceRefusal,
        detail: REFUSAL_DETAIL[sourceRefusal](host),
      }
    : {
        status: 'supported',
        bounds:
          input.nodeBuildPolicy && host.platform === BUILD_ENFORCEMENT_PLATFORM
            ? SCOPE_HELD
            : UNBOUNDED,
      };
  return {
    schema: 'execution-capability/v1',
    host,
    supervisor,
    nodeBuildPolicy: input.nodeBuildPolicy ? 'declared' : 'not-configured',
    runtime: runtimeBounds(supervisor, host.platform),
    sourceBuild,
    artifactDelivery: artifactDelivery({ ...input, supervisor }),
    detachedDelivery:
      (input.detachedReleaseManager ?? host.platform === BUILD_ENFORCEMENT_PLATFORM)
        ? { status: 'supported' }
        : {
            status: 'refused',
            refusal: 'release-detach-unsupported',
            detail:
              'this host has neither systemd-run nor launchd to own a release beyond the connection that starts it; a release here runs in the foreground',
          },
    reusedOutputCopy: reusedOutputCopy(host.platform),
    boundaries: hostBoundaries(host.platform),
  };
}

/** The host's half of the capability, as a pure function of the facts it is given. */
export function describeNodeExecutionCapability(input: {
  host: ExecutionHost;
  nodeBuildPolicy: boolean;
  missingLauncherTools?: readonly string[] | undefined;
  detachedReleaseManager?: boolean | undefined;
}): NodeExecutionCapability {
  const { host } = input;
  const reused = reusedOutputCopy(host.platform);
  return {
    schema: 'node-execution-capability/v1',
    host,
    nodeBuildPolicy: input.nodeBuildPolicy ? 'declared' : 'not-configured',
    launcherToolGaps: [...(input.missingLauncherTools ?? [])],
    runtimeBySupervisor: {
      systemd: runtimeBounds('systemd', host.platform),
      pm2: runtimeBounds('pm2', host.platform),
    },
    sourceBuildBounds:
      input.nodeBuildPolicy && host.platform === BUILD_ENFORCEMENT_PLATFORM
        ? SCOPE_HELD
        : UNBOUNDED,
    detachedDelivery:
      (input.detachedReleaseManager ?? host.platform === BUILD_ENFORCEMENT_PLATFORM)
        ? { status: 'supported' }
        : {
            status: 'refused',
            refusal: 'release-detach-unsupported',
            detail:
              'this host has neither systemd-run nor launchd to own a release beyond the connection that starts it; a release here runs in the foreground',
          },
    reusedOutputCopy: reused,
    boundaries: hostBoundaries(host.platform),
  };
}

function reusedOutputCopy(
  platform: NodeJS.Platform,
): ExecutionCapability['reusedOutputCopy'] {
  const refusal = anchoredCopyRefusal(platform);
  return refusal ? { status: 'refused', ...refusal } : { status: 'supported' };
}

/**
 * The properties a Linux node keeps and this platform keeps more weakly.
 *
 * Named by what the platform lacks, not by what was tested: `fsync` on APFS reaches the drive's
 * cache and only `F_FULLFSYNC` reaches the medium, which the engine does not issue; the writer
 * of an nginx route log is found through `/proc`, which only Linux has.
 */
function hostBoundaries(platform: NodeJS.Platform): ExecutionCapability['boundaries'] {
  if (platform === BUILD_ENFORCEMENT_PLATFORM) return [];
  return [
    {
      id: 'durable-write-reaches-drive-cache',
      detail:
        'a durable write is fsync, which on this platform reaches the drive cache and not the medium (no F_FULLFSYNC); a power loss can undo the last one',
    },
    {
      id: 'route-log-writer-unresolved',
      detail:
        'the process writing an nginx route log is identified through /proc, which this platform lacks, so the writer check reports unresolved and never verified',
    },
  ];
}

function artifactDelivery(input: {
  project: ReleaseProject;
  host: ExecutionHost;
  nodeBuildPolicy: boolean;
  supervisor: string;
  missingLauncherTools?: readonly string[] | undefined;
  artifact?: ArtifactIdentity | undefined;
}): ExecutionCapability['artifactDelivery'] {
  const { project, host } = input;
  if (resolveBuildMode(project) !== 'portable-artifact')
    return {
      status: 'refused',
      refusal: 'artifact-channel-requires-portable-build',
      detail: 'this project builds in place, so its bytes are not portable to a receiver',
    };
  if (input.supervisor === 'systemd' && host.platform !== BUILD_ENFORCEMENT_PLATFORM)
    return {
      status: 'refused',
      refusal: 'supervisor-unsupported-on-platform',
      detail: `the systemd supervisor runs only on ${BUILD_ENFORCEMENT_PLATFORM}; this host is ${host.platform}`,
    };
  if (input.missingLauncherTools && input.missingLauncherTools.length > 0)
    return {
      status: 'refused',
      refusal: 'launcher-tools-missing',
      detail: `the launcher that takes an artifact on this host needs ${input.missingLauncherTools.join('; ')}, which this host lacks`,
    };
  const mismatch = input.artifact
    ? artifactTargetMismatch(input.artifact, {
        ...host,
        runsNothing: project.processes.length === 0,
      })
    : null;
  if (mismatch !== null)
    return { status: 'refused', refusal: 'platform-mismatch', detail: mismatch };
  const gateRefusal = enforcementRefusal(
    databaseGateCommands(project),
    host,
    input.nodeBuildPolicy,
  );
  if (gateRefusal)
    return {
      status: 'refused',
      refusal: gateRefusal,
      detail: `${REFUSAL_DETAIL[gateRefusal](host)}; the receiver still runs the gates that read the database`,
    };
  return { status: 'supported' };
}

/** The capability of this host for a project: its platform and whether the node declares a build policy. */
export async function readExecutionCapability(input: {
  project: ReleaseProject;
  artifact?: ArtifactIdentity | undefined;
  /** The node profile whose neighbour holds the build policy; absent means this host's own. */
  profileFile?: string | undefined;
  host?: ExecutionHost | undefined;
}): Promise<ExecutionCapability> {
  const profile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  return describeExecutionCapability({
    project: input.project,
    host: input.host ?? currentExecutionHost(),
    nodeBuildPolicy: (await readBuildResourcePolicy(profile)) !== null,
    missingLauncherTools: launcherToolGaps((tool) => Bun.which(tool) !== null),
    artifact: input.artifact,
    /* What owns a detached release here: systemd-run on Linux, launchd on macOS. */
    detachedReleaseManager:
      Bun.which('systemd-run') !== null ||
      (process.platform === 'darwin' && Bun.which('launchctl') !== null),
  });
}

/** The capability of this host, gathered from the machine and the node profile; no project is asked. */
export async function readNodeExecutionCapability(
  input: { profileFile?: string | undefined; host?: ExecutionHost | undefined } = {},
): Promise<NodeExecutionCapability> {
  const profile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  return describeNodeExecutionCapability({
    host: input.host ?? currentExecutionHost(),
    nodeBuildPolicy: (await readBuildResourcePolicy(profile)) !== null,
    missingLauncherTools: launcherToolGaps((tool) => Bun.which(tool) !== null),
    detachedReleaseManager:
      Bun.which('systemd-run') !== null ||
      (process.platform === 'darwin' && Bun.which('launchctl') !== null),
  });
}

/**
 * Refuse, before anything is written, the way of releasing this host cannot carry.
 *
 * The way is the one the request takes: an artifact is delivered, anything else builds here.
 */
export function assertExecutionModelSupported(
  capability: ExecutionCapability,
  model: 'sourceBuild' | 'artifactDelivery',
): void {
  const verdict = capability[model];
  if (verdict.status === 'refused')
    throw new Error(`${verdict.refusal}: ${verdict.detail}`);
}
