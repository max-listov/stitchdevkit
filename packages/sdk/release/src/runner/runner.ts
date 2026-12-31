import { loadOnDemand } from '../../../src/load-on-demand.ts';
import { withSharedUmask } from '../../../src/shared-umask.ts';
import {
  LAUNCHER_REFUSAL_FILE_ENVIRONMENT,
  leaveLauncherRefusal,
} from '../artifact/launcher-refusal.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ReleaseCommandSchema } from '../engine/release-command-name.ts';
import type { RunnerCommand, RunnerContext } from './runner-command.ts';

const OPERATOR_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'read-deployment-reservation-recovery',
  'recover-deployment-reservations',
  'recover-database-maintenance',
  'discard-candidate',
  'recover-unsettled-activation',
  'explain',
  'check',
]);

const INSPECTION_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'lock-file',
  'lock-wait-seconds',
  'runtime-root',
  'launcher-settings',
  'active-runtime-manifest-read',
  'observation-read',
  'observation-receipt-read',
  'release-log-read',
  'observation-append',
  'observation-operator-record',
  'observation-compact',
  'observation-reconcile',
  'cancel',
  'artifact-held',
  'site-readiness',
  'site-address',
  'install-environment',
  'prepare-first-host',
  'control-status',
]);

const VERIFICATION_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'verify',
  'verify-evidence',
]);

const DIRECT_ENGINE_COMMANDS: ReadonlySet<string> = new Set([
  'gate',
  'gc',
  'manual-rollback',
]);

/**
 * Whether the engine answers `name`: a command of its own, or one of the release runs a node starts
 * (`auto`, `rollback`, …). Anything else reaching the engine is a typing error, not a release run.
 */
export function isReleaseEngineCommand(name: string): boolean {
  return (
    OPERATOR_COMMAND_NAMES.has(name) ||
    INSPECTION_COMMAND_NAMES.has(name) ||
    VERIFICATION_COMMAND_NAMES.has(name) ||
    DIRECT_ENGINE_COMMANDS.has(name) ||
    ReleaseCommandSchema.safeParse(name).success
  );
}

// load-on-demand: each engine command family loads only when invoked so hot launcher commands (`launcher-settings`, `control-status`, `gc`) skip the full release engine graph.
async function resolveEngineCommand(name: string | undefined): Promise<RunnerCommand> {
  if (name === 'gate')
    return (await loadOnDemand(() => import('./runner-gate.ts'))).runGate;
  if (name === 'gc') return (await loadOnDemand(() => import('./runner-gc.ts'))).runGc;
  if (name === 'manual-rollback')
    return (await loadOnDemand(() => import('./runner-manual-rollback.ts')))
      .runManualRollback;
  if (name !== undefined && INSPECTION_COMMAND_NAMES.has(name)) {
    const { INSPECTION_COMMANDS } = await loadOnDemand(
      () => import('./runner-inspection-commands.ts'),
    );
    const handler = INSPECTION_COMMANDS[name];
    if (handler) return handler;
  }
  if (name !== undefined && OPERATOR_COMMAND_NAMES.has(name)) {
    const { OPERATOR_COMMANDS } = await loadOnDemand(
      () => import('./runner-operator-commands.ts'),
    );
    const handler = OPERATOR_COMMANDS[name];
    if (handler) return handler;
  }
  if (name !== undefined && VERIFICATION_COMMAND_NAMES.has(name)) {
    const { VERIFICATION_COMMANDS } = await loadOnDemand(
      () => import('./runner-verification-commands.ts'),
    );
    const handler = VERIFICATION_COMMANDS[name];
    if (handler) return handler;
  }
  return (await loadOnDemand(() => import('./runner-run.ts'))).runReleaseCommand;
}

/** A project whose root the node already answered is read as it is; any other asks this node's registry. */
async function withBoundRuntimeRoot(
  project: ReleaseProject,
  targetRoot: string | undefined,
): Promise<ReleaseProject> {
  if (project.runtimeRoot) return project;
  // load-on-demand: the node's profile is read only for a project that is not bound to its root yet.
  const { projectWithNodeRuntimeRoot } = await loadOnDemand(
    () => import('./runner-node-context.ts'),
  );
  return await projectWithNodeRuntimeRoot(project, {}, targetRoot);
}

export async function runReleaseEngineCli(
  project: ReleaseProject,
  projectRoot: string,
  args: string[],
  capabilities: RunnerContext['capabilities'] = {},
): Promise<void> {
  const commandName = args[0];
  try {
    const inspectedProject =
      commandName !== undefined &&
      commandName !== 'lock-wait-seconds' &&
      INSPECTION_COMMAND_NAMES.has(commandName)
        ? await withBoundRuntimeRoot(project, capabilities.targetRoot)
        : project;
    const command = await resolveEngineCommand(commandName);
    await withSharedUmask(() =>
      command({
        project: inspectedProject,
        projectRoot,
        args,
        capabilities,
      }),
    );
  } catch (error) {
    /*
     * A run its launcher started, refused before the engine admitted it, has no attempt to say
     * why: the launcher's guardian reads the coded refusal left here and hands it to the operator.
     */
    await leaveLauncherRefusal(Bun.env[LAUNCHER_REFUSAL_FILE_ENVIRONMENT], error);
    throw error;
  }
}
