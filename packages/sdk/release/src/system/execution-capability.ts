import { z } from 'zod';
import type { ArtifactIdentity } from '../artifact/artifact-identity-contract.ts';
import { readBuildResourcePolicy } from '../build/build-resource-policy.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import {
  BuildBoundsSchema,
  evaluateArtifactDelivery,
  evaluateDetachedDelivery,
  evaluateSourceBuild,
  hostBoundaries,
  RefusedSchema,
  RuntimeBoundsSchema,
  reusedOutputCopy,
  runtimeBounds,
  sourceBuildBounds,
} from './execution-capability-rules.ts';
import {
  GitVersionCapabilitySchema,
  readGitVersionOutput,
  resolveGitCapability,
} from './git-version.ts';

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
  /** Whether the host's `git` meets `MINIMUM_GIT_VERSION` for worktree inventory. */
  git: GitVersionCapabilitySchema,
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
  git: GitVersionCapabilitySchema,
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
  /** Raw `git --version` output from the host, `null` if unreadable; omitted reports `git.status: 'unknown'`. */
  gitVersion?: string | null | undefined;
  /** What the launcher needs and the host lacks, from `launcherToolGaps`; none by default. */
  missingLauncherTools?: readonly string[] | undefined;
  /** The artifact about to be delivered, when one is in hand; its target is judged against the host. */
  artifact?: ArtifactIdentity | undefined;
  /** Whether the host has `systemd-run` to own a detached release; by default, a Linux host does. */
  detachedReleaseManager?: boolean | undefined;
}): ExecutionCapability {
  const { project, host } = input;
  const supervisor = project.processSupervisor.id;
  const git = resolveGitCapability(input.gitVersion);
  return {
    schema: 'execution-capability/v1',
    host,
    supervisor,
    nodeBuildPolicy: input.nodeBuildPolicy ? 'declared' : 'not-configured',
    git,
    runtime: runtimeBounds(supervisor, host.platform),
    sourceBuild: evaluateSourceBuild({
      project,
      host,
      nodeBuildPolicy: input.nodeBuildPolicy,
      git,
    }),
    artifactDelivery: evaluateArtifactDelivery({ ...input, supervisor, git }),
    detachedDelivery: evaluateDetachedDelivery(
      host.platform,
      input.detachedReleaseManager,
    ),
    reusedOutputCopy: reusedOutputCopy(host.platform),
    boundaries: hostBoundaries(host.platform),
  };
}

/** The host's half of the capability, as a pure function of the facts it is given. */
export function describeNodeExecutionCapability(input: {
  host: ExecutionHost;
  nodeBuildPolicy: boolean;
  /** Raw `git --version` output from the host, `null` if unreadable; omitted reports `git.status: 'unknown'`. */
  gitVersion?: string | null | undefined;
  missingLauncherTools?: readonly string[] | undefined;
  detachedReleaseManager?: boolean | undefined;
}): NodeExecutionCapability {
  const { host } = input;
  const git = resolveGitCapability(input.gitVersion);
  return {
    schema: 'node-execution-capability/v1',
    host,
    nodeBuildPolicy: input.nodeBuildPolicy ? 'declared' : 'not-configured',
    git,
    launcherToolGaps: [...(input.missingLauncherTools ?? [])],
    runtimeBySupervisor: {
      systemd: runtimeBounds('systemd', host.platform),
      pm2: runtimeBounds('pm2', host.platform),
    },
    sourceBuildBounds: sourceBuildBounds(host.platform, input.nodeBuildPolicy),
    detachedDelivery: evaluateDetachedDelivery(
      host.platform,
      input.detachedReleaseManager,
    ),
    reusedOutputCopy: reusedOutputCopy(host.platform),
    boundaries: hostBoundaries(host.platform),
  };
}

async function readHostCapabilityFacts(input: {
  profileFile?: string | undefined;
  host?: ExecutionHost | undefined;
  gitVersion?: string | null | undefined;
}) {
  const profile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  return {
    host: input.host ?? currentExecutionHost(),
    nodeBuildPolicy: (await readBuildResourcePolicy(profile)) !== null,
    gitVersion:
      input.gitVersion === undefined ? await readGitVersionOutput() : input.gitVersion,
    missingLauncherTools: launcherToolGaps((tool) => Bun.which(tool) !== null),
    /* What owns a detached release here: systemd-run on Linux, launchd on macOS. */
    detachedReleaseManager:
      Bun.which('systemd-run') !== null ||
      (process.platform === 'darwin' && Bun.which('launchctl') !== null),
  };
}

/** The capability of this host for a project: its platform and whether the node declares a build policy. */
export async function readExecutionCapability(input: {
  project: ReleaseProject;
  artifact?: ArtifactIdentity | undefined;
  /** The node profile whose neighbour holds the build policy; absent means this host's own. */
  profileFile?: string | undefined;
  host?: ExecutionHost | undefined;
  gitVersion?: string | null | undefined;
}): Promise<ExecutionCapability> {
  return describeExecutionCapability({
    project: input.project,
    artifact: input.artifact,
    ...(await readHostCapabilityFacts(input)),
  });
}

/** The capability of this host, gathered from the machine and the node profile; no project is asked. */
export async function readNodeExecutionCapability(
  input: {
    profileFile?: string | undefined;
    host?: ExecutionHost | undefined;
    gitVersion?: string | null | undefined;
  } = {},
): Promise<NodeExecutionCapability> {
  return describeNodeExecutionCapability(await readHostCapabilityFacts(input));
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
