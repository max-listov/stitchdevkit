import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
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
  | 'ssh'
  | 'local'
  | {
      readonly mode: 'ssh';
      readonly sshHost?: string;
      readonly sshAgent?: 'allowed' | 'none';
      readonly remoteCommand?: string;
    }
  | {
      readonly mode: 'local';
      readonly localLocation?: RetiredHandoffLocalLocation;
    };

/**
 * Probe the target node for a verified retired-deployment handoff matching `project`.
 *
 * Returns `null` whenever `project` declares no observation identity or the node reports
 * `active` / `absent` / `incomplete` (or is unreachable over headless SSH). Throws on structured
 * node corruption.
 */
export async function probeProjectRetiredDeploymentHandoff(input: {
  readonly project: ReleaseProject;
  readonly target: ProjectRetiredHandoffTarget;
  readonly signal?: AbortSignal;
}): Promise<RetiredDeploymentHandoff | null> {
  const identity = resolveReleaseObservationIdentity(input.project);
  if (!identity) return null;
  const runtimeRoot = input.project.runtimeRoot
    ? releaseRuntimeRoot(input.project)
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
  const sshHost =
    typeof input.target === 'object' && input.target.sshHost
      ? input.target.sshHost
      : input.project.sshHost;
  const sshAgent =
    typeof input.target === 'object' && input.target.sshAgent
      ? input.target.sshAgent
      : input.project.sshAgent;
  const remoteCommand =
    typeof input.target === 'object' ? input.target.remoteCommand : undefined;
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
    readonly project: ReleaseProject;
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
