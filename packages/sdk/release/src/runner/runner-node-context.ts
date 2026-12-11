import { z } from 'zod';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  describeDeploymentRootConflict,
  inspectDeploymentRoot,
  readDeploymentRootRegistry,
} from '../deployment/roots.ts';
import { type ReleaseOptions, ReleaseOptionsSchema } from '../engine/options-schema.ts';
import {
  hostAppsPlatformPaths,
  nodeObservationStateRootForContext,
} from '../host-apps/paths.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../host-apps/profile.ts';

const ReleaseNodeContextSchema = z.strictObject({
  nodeStateRoot: ReleaseOptionsSchema.shape.nodeStateRoot,
  nodeProfileFile: ReleaseOptionsSchema.shape.nodeProfileFile,
});
export type ReleaseNodeContext = Pick<
  ReleaseOptions,
  'nodeStateRoot' | 'nodeProfileFile'
>;

export function readRunnerProcessMode(args: string[]): ReleaseOptions['processMode'] {
  const index = args.indexOf('--process-mode');
  return ReleaseOptionsSchema.shape.processMode.parse(
    index < 0 ? undefined : args[index + 1],
  );
}

/** The native runner resolves its owner once; the engine only receives that context. */
export async function readReleaseNodeContext(
  explicit: ReleaseNodeContext = {},
  project?: ReleaseProject,
  targetRoot?: string,
): Promise<ReleaseNodeContext> {
  const profileFile =
    explicit.nodeProfileFile ??
    hostAppsPlatformPaths(targetRoot === undefined ? {} : { targetRoot }).profileFile;
  if (!(await Bun.file(profileFile).exists())) {
    if (explicit.nodeProfileFile) throw new Error('release-node-profile-unavailable');
    return explicit;
  }
  const profile = await readHostAppsProfile({ profileFile });
  return {
    nodeStateRoot:
      explicit.nodeStateRoot ??
      (project && !resolveReleaseObservationIdentity(project)
        ? undefined
        : profile.stateRoot),
    nodeProfileFile: profileFile,
  };
}

/** Launcher discovery and retained inspection use the registry that assigns the root. */
export async function projectWithNodeRuntimeRoot(
  project: ReleaseProject,
  explicit: ReleaseNodeContext = {},
  targetRoot?: string,
): Promise<ReleaseProject> {
  if (project.runtimeRoot) return project;
  const { nodeStateRoot } = await readReleaseNodeContext(explicit, project, targetRoot);
  const identity = resolveReleaseObservationIdentity(project);
  if (!nodeStateRoot || !identity) return project;
  const assignment = inspectDeploymentRoot({
    registry: await readDeploymentRootRegistry(nodeStateRoot),
    identity,
  });
  if (assignment.status !== 'assigned')
    throw new Error(describeDeploymentRootConflict(assignment));
  return { ...project, runtimeRoot: assignment.runtimeRoot };
}

/**
 * Where the node this runner runs on lists the deployments its observers read, found the way a
 * release run finds it: from the node's profile, when the machine has one. Null on a machine that
 * is not a node, and for a project that names no deployment.
 */
export async function nodeObservationStateRootOfThisMachine(
  project: ReleaseProject,
  targetRoot?: string,
): Promise<string | null> {
  const context = await readReleaseNodeContext({}, project, targetRoot);
  if (!context.nodeProfileFile || !context.nodeStateRoot) return null;
  return nodeObservationStateRootForContext({
    stateRoot: context.nodeStateRoot,
    profileFile: context.nodeProfileFile,
    ...(targetRoot === undefined ? {} : { targetRoot }),
  });
}

export function bindReleaseOptionsToNodeProfile(
  options: ReleaseOptions,
  profile: HostAppsProfile,
  profileFile: string,
): ReleaseOptions {
  return ReleaseOptionsSchema.parse({
    ...options,
    nodeStateRoot: options.nodeStateRoot ?? profile.stateRoot,
    nodeProfileFile: options.nodeProfileFile ?? profileFile,
  });
}

export function releaseNodeContextArguments(context: ReleaseNodeContext): string[] {
  return [
    ...(context.nodeStateRoot ? ['--node-state-root', context.nodeStateRoot] : []),
    ...(context.nodeProfileFile ? ['--node-profile-file', context.nodeProfileFile] : []),
  ];
}

export function readReleaseNodeContextArguments(args: string[]): ReleaseNodeContext {
  const values: Record<string, string> = {};
  for (const [flag, key] of [
    ['--node-state-root', 'nodeStateRoot'],
    ['--node-profile-file', 'nodeProfileFile'],
  ]) {
    if (!flag || !key) continue;
    const index = args.indexOf(flag);
    if (index < 0) continue;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    values[key] = value;
  }
  return ReleaseNodeContextSchema.parse(values);
}
