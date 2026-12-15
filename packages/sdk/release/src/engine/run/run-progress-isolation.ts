import path from 'node:path';
import type { Actor } from '../../../../src/actor.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../../../src/node-target-root.ts';
import {
  openRunProgress,
  type RunProgressSession,
} from '../../../../src/run-progress.ts';
import {
  parseRunProgressEnvironment,
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
} from '../../../../src/run-progress-contract.ts';
import { isHostRunProgressRoot } from '../../../../src/run-progress-store.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { readNodeRunPolicy, resolveNodeQueueState } from '../../node/run-policy.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { ReleaseStage } from '../schema-core.ts';

const DISABLED_PROGRESS_ENV: Readonly<Record<string, string>> = Object.freeze({
  [RUN_PROGRESS_ENVIRONMENT]: RUN_PROGRESS_DISABLED,
});

/**
 * Determine whether a release invocation targets an isolated fixture/test node rather than the
 * host's ambient node state. Used both by `openReleaseRunProgress` and by direct `prepareRelease`
 * callers so fixture runs never leak into the host `run-progress/` directory.
 */
export async function resolveReleaseProgressIsolation(
  options: ReleaseOptions,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<
  | { mode: 'disabled' }
  | { mode: 'isolated-node'; stateRoot: string }
  | { mode: 'ambient' }
> {
  if (environment[RUN_PROGRESS_ENVIRONMENT] === RUN_PROGRESS_DISABLED) {
    return { mode: 'disabled' };
  }
  const refuseRealHost = environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1';
  const hasSyntheticNodeRoot =
    environment[NODE_ROOT_ENVIRONMENT] !== undefined &&
    path.resolve(environment[NODE_ROOT_ENVIRONMENT]) !== '/';
  const installed = hostAppsPlatformPaths({});

  if (options.nodeProfileFile !== undefined) {
    // tolerates: an unreadable profile isolates progress rather than inheriting ambient host state.
    const profile = await readHostAppsProfile({
      profileFile: options.nodeProfileFile,
    }).catch(() => null);
    if (profile === null || profile.environment === 'test') {
      return { mode: 'disabled' };
    }
    const isInstalledProfile =
      path.resolve(profile.stateRoot) === installed.stateRoot &&
      path.resolve(options.nodeProfileFile) === installed.profileFile;
    if (!isInstalledProfile) {
      // tolerates: an unreadable node policy leaves the isolated release without host progress.
      const queueState = await resolveNodeQueueState(options.nodeProfileFile).catch(
        () => null,
      );
      if (queueState !== null) {
        return {
          mode: 'isolated-node',
          stateRoot: queueState.stateRoot,
        };
      }
      return { mode: 'disabled' };
    }
    if (refuseRealHost) return { mode: 'disabled' };
    return { mode: 'ambient' };
  }

  if (refuseRealHost) {
    if (!hasSyntheticNodeRoot) return { mode: 'disabled' };
    const inherited = parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
    if (inherited !== null && (await isHostRunProgressRoot(inherited.root))) {
      return { mode: 'disabled' };
    }
  }
  if (
    options.nodeObservationStateRoot !== undefined &&
    path.resolve(options.nodeObservationStateRoot) !== installed.observationStateRoot
  ) {
    return { mode: 'disabled' };
  }
  if (
    options.nodeStateRoot !== undefined &&
    path.resolve(options.nodeStateRoot) !== installed.stateRoot
  ) {
    return { mode: 'disabled' };
  }
  return { mode: 'ambient' };
}

/** Open node-level progress only for real node runs or isolated nodes with their own policy. */
export async function openReleaseRunProgress(
  options: ReleaseOptions,
  plannedStages: readonly ReleaseStage[],
): Promise<{
  runProgress: RunProgressSession | null;
  gateProgressEnvironment: Readonly<Record<string, string>>;
}> {
  const steps = plannedStages.map((stage, index) => ({ name: stage, wave: index + 1 }));
  const base: {
    kind: 'release';
    label: string;
    project: string;
    steps: Array<{ name: string; wave: number }>;
    actor?: Actor;
  } = {
    kind: 'release',
    label: `release-${options.command}`,
    project: options.project.id,
    steps,
    ...(options.actor ? { actor: options.actor } : {}),
  };
  const isolation = await resolveReleaseProgressIsolation(options, Bun.env);
  if (isolation.mode === 'disabled') {
    return { runProgress: null, gateProgressEnvironment: DISABLED_PROGRESS_ENV };
  }
  if (isolation.mode === 'isolated-node') {
    const session = await openRunProgress({
      ...base,
      progressRoot: path.join(isolation.stateRoot, 'run-progress'),
      visibility: 'group',
      environment: {},
    });
    return {
      runProgress: session,
      gateProgressEnvironment:
        session.id !== null ? session.childEnvironment() : DISABLED_PROGRESS_ENV,
    };
  }
  if (Bun.env[RUN_PROGRESS_ENVIRONMENT]) {
    const session = await openRunProgress({ ...base, environment: Bun.env });
    return {
      runProgress: session,
      gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
    };
  }
  if (options.nodeProfileFile !== undefined) {
    // tolerates: an unreadable node policy does not prevent the release from running without node progress.
    const policy = await readNodeRunPolicy(options.nodeProfileFile).catch(() => null);
    if (policy !== null) {
      const session = await openRunProgress({
        ...base,
        progressRoot: path.join(
          policy.policy.admissionRoot ?? policy.stateRoot,
          'run-progress',
        ),
        visibility: 'group',
        environment: Bun.env,
      });
      return {
        runProgress: session,
        gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
      };
    }
  }
  if (options.nodeObservationStateRoot !== undefined) {
    const session = await openRunProgress({ ...base, environment: Bun.env });
    return {
      runProgress: session,
      gateProgressEnvironment: session.id !== null ? session.childEnvironment() : {},
    };
  }
  return { runProgress: null, gateProgressEnvironment: {} };
}
