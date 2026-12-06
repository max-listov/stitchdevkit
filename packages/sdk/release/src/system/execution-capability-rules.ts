import { z } from 'zod';
import type { ArtifactIdentity } from '../artifact/artifact-identity-contract.ts';
import { artifactTargetMismatch } from '../artifact/hermetic-artifact.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import {
  BUILD_ENFORCEMENT_PLATFORM,
  type BuildResourceRefusal,
  buildResourceEnforcementRefusal,
} from '../build/build-resource-enforcement.ts';
import type { ReleaseCommand } from '../contract/command-schema.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { anchoredCopyRefusal } from '../engine/stages/prepare-tree.ts';
import type { GitVersionCapability } from './git-version.ts';

/**
 * How firmly a host holds one boundary of the work it runs.
 *
 * `enforced`: the operating system's resource manager holds it and stops the work at the line.
 * `watched`: the engine or the supervisor looks and acts afterwards, so a process can exceed the
 * number in between. `unavailable`: nothing on this host holds or watches it. A boundary that
 * cannot be held is reported, never written off as met.
 */
const ResourceEnforcementSchema = z.enum(['enforced', 'watched', 'unavailable']);

export const RuntimeBoundsSchema = z.strictObject({
  memory: ResourceEnforcementSchema,
  cpu: ResourceEnforcementSchema,
  processTree: ResourceEnforcementSchema,
});

export const BuildBoundsSchema = RuntimeBoundsSchema.extend({
  scratch: ResourceEnforcementSchema,
  wallTime: ResourceEnforcementSchema,
});

export const RefusedSchema = z.strictObject({
  status: z.literal('refused'),
  /** The code the engine itself refuses with, so the answer before a write is the answer after it. */
  refusal: z.string().min(1),
  detail: z.string().min(1),
});

type RuntimeBounds = z.infer<typeof RuntimeBoundsSchema>;
type BuildBounds = z.infer<typeof BuildBoundsSchema>;
type RefusedVerdict = z.infer<typeof RefusedSchema>;

interface CapabilityHostShape {
  platform: NodeJS.Platform;
  arch: string;
  runtimeVersion: string;
}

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
export function runtimeBounds(
  supervisor: string,
  platform: NodeJS.Platform,
): RuntimeBounds {
  if (supervisor === 'systemd' && platform === BUILD_ENFORCEMENT_PLATFORM)
    return { memory: 'enforced', cpu: 'enforced', processTree: 'enforced' };
  if (supervisor === 'pm2')
    return { memory: 'watched', cpu: 'unavailable', processTree: 'unavailable' };
  return NO_RUNTIME_BOUNDS;
}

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

export function sourceBuildBounds(
  platform: NodeJS.Platform,
  nodeBuildPolicy: boolean,
): BuildBounds {
  return nodeBuildPolicy && platform === BUILD_ENFORCEMENT_PLATFORM
    ? SCOPE_HELD
    : UNBOUNDED;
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
  host: CapabilityHostShape,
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

const REFUSAL_DETAIL: Record<
  BuildResourceRefusal,
  (host: CapabilityHostShape) => string
> = {
  'build-resource-enforcement-unsupported-platform': (host) =>
    `${host.platform} has no cgroup resource manager, so the memory, CPU and process-tree bounds the node holds a build to cannot be held here; the bounds are not dropped`,
  'build-resource-limits-requires-node-policy': () =>
    'a command declares build resource limits and this node declares no build resource policy to hold them',
  'build-resource-class-requires-node-policy': () =>
    'a command names a build resource class and this node declares no build resource policy to resolve it',
};

export function evaluateSourceBuild(input: {
  project: ReleaseProject;
  host: CapabilityHostShape;
  nodeBuildPolicy: boolean;
  git: GitVersionCapability;
}): { status: 'supported'; bounds: BuildBounds } | RefusedVerdict {
  const sourceRefusal = enforcementRefusal(
    sourceBuildCommands(input.project),
    input.host,
    input.nodeBuildPolicy,
  );
  if (sourceRefusal) {
    return {
      status: 'refused',
      refusal: sourceRefusal,
      detail: REFUSAL_DETAIL[sourceRefusal](input.host),
    };
  }
  if (input.git.status === 'refused') {
    return {
      status: 'refused',
      refusal: input.git.refusal,
      detail: input.git.detail,
    };
  }
  return {
    status: 'supported',
    bounds: sourceBuildBounds(input.host.platform, input.nodeBuildPolicy),
  };
}

export function evaluateDetachedDelivery(
  platform: NodeJS.Platform,
  detachedReleaseManager: boolean | undefined,
): { status: 'supported' } | RefusedVerdict {
  return (detachedReleaseManager ?? platform === BUILD_ENFORCEMENT_PLATFORM)
    ? { status: 'supported' }
    : {
        status: 'refused',
        refusal: 'release-detach-unsupported',
        detail:
          'this host has neither systemd-run nor launchd to own a release beyond the connection that starts it; a release here runs in the foreground',
      };
}

export function reusedOutputCopy(
  platform: NodeJS.Platform,
): { status: 'supported' } | RefusedVerdict {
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
export function hostBoundaries(
  platform: NodeJS.Platform,
): Array<{ id: string; detail: string }> {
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

export function evaluateArtifactDelivery(input: {
  project: ReleaseProject;
  host: CapabilityHostShape;
  nodeBuildPolicy: boolean;
  supervisor: string;
  git: GitVersionCapability;
  missingLauncherTools?: readonly string[] | undefined;
  artifact?: ArtifactIdentity | undefined;
}): { status: 'supported' } | RefusedVerdict {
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
  if (input.git.status === 'refused')
    return {
      status: 'refused',
      refusal: input.git.refusal,
      detail: input.git.detail,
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
