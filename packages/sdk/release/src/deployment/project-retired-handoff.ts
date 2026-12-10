import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type {
  ReachableReleaseProject,
  RepositoryReleaseProject,
} from '../contract/project.ts';
import {
  probeRetiredDeploymentHandoff,
  RETIRED_DEPLOYMENT_HANDOFF_ENV,
  type RetiredDeploymentHandoff,
  type RetiredHandoffLocalLocation,
  withMaterializedRetiredHandoff,
} from './retired-handoff.ts';

/**
 * Target mode for probing a verified retired-deployment handoff on behalf of a `ReleaseProject`.
 */
export type ProjectRetiredHandoffTarget =
  | 'local'
  | {
      readonly mode: 'ssh';
      /** The node's facts this probe reads: the gates themselves read none. */
      readonly sshHost: string;
      readonly sshAgent?: 'allowed' | 'none';
      readonly remoteCommand?: string;
      readonly runtimeRoot?: string;
    }
  | {
      readonly mode: 'local';
      readonly localLocation?: RetiredHandoffLocalLocation;
      readonly runtimeRoot?: string;
    };

/** The probe of the node a bound project is released to, with the facts it reads. */
export function sshRetiredHandoffTarget(
  project: ReachableReleaseProject,
): ProjectRetiredHandoffTarget {
  return {
    mode: 'ssh',
    sshHost: project.sshHost,
    ...(project.sshAgent ? { sshAgent: project.sshAgent } : {}),
    ...(project.runtimeRoot ? { runtimeRoot: project.runtimeRoot } : {}),
  };
}

/**
 * Probe the target node for a verified retired-deployment handoff matching `project`.
 *
 * Returns `null` whenever `project` declares no observation identity or the node reports
 * `active` / `absent` / `incomplete` (or is unreachable over headless SSH). Throws on structured
 * node corruption.
 */
export async function probeProjectRetiredDeploymentHandoff(input: {
  readonly project: RepositoryReleaseProject;
  readonly target: ProjectRetiredHandoffTarget;
  readonly signal?: AbortSignal;
}): Promise<RetiredDeploymentHandoff | null> {
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity) return null;
  const runtimeRoot =
    typeof input.target === 'object' && input.target.runtimeRoot
      ? input.target.runtimeRoot
      : null;
  if (
    input.target === 'local' ||
    (typeof input.target === 'object' && input.target.mode === 'local')
  ) {
    const localLocation =
      typeof input.target === 'object' ? input.target.localLocation : undefined;
    return probeRetiredDeploymentHandoff({
      identity,
      runtimeRoot,
      target: {
        mode: 'local',
        ...(localLocation ? { localLocation } : {}),
      },
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
  const { sshHost, sshAgent, remoteCommand } = input.target;
  return probeRetiredDeploymentHandoff({
    identity,
    runtimeRoot,
    target: {
      mode: 'ssh',
      sshHost,
      ...(sshAgent ? { sshAgent } : {}),
      ...(remoteCommand ? { remoteCommand } : {}),
    },
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

/**
 * Run `action` with an optional project-level retired-deployment handoff materialized and scoped
 * to `projectRoot`. Reuses caller-provided handoff env directly when already supplied.
 */
export async function withProjectRetiredHandoff<T>(
  input: {
    readonly project: RepositoryReleaseProject;
    readonly projectRoot: string;
    readonly env?: Record<string, string | undefined>;
    readonly target?: ProjectRetiredHandoffTarget;
    readonly signal?: AbortSignal;
  },
  action: (env: Record<string, string | undefined> | undefined) => Promise<T>,
): Promise<T> {
  if (
    !input.target ||
    (input.env !== undefined && input.env[RETIRED_DEPLOYMENT_HANDOFF_ENV] !== undefined)
  ) {
    return action(input.env);
  }
  const handoff = await probeProjectRetiredDeploymentHandoff({
    project: input.project,
    target: input.target,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return withMaterializedRetiredHandoff(
    handoff,
    (handoffEnv) => action({ ...(input.env ?? {}), ...handoffEnv }),
    { repositoryRoot: input.projectRoot },
  );
}
