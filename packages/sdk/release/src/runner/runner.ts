import {
  LAUNCHER_REFUSAL_FILE_ENVIRONMENT,
  leaveLauncherRefusal,
} from '../artifact/launcher-refusal.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ReleaseCommandSchema } from '../engine/schema-core.ts';
import { withReleaseUmask } from './release-umask.ts';
import type { RunnerCommand, RunnerContext } from './runner-command.ts';
import { runGate } from './runner-gate.ts';
import { runGc } from './runner-gc.ts';
import { INSPECTION_COMMANDS } from './runner-inspection-commands.ts';
import { runManualRollback } from './runner-manual-rollback.ts';
import { projectWithNodeRuntimeRoot } from './runner-node-context.ts';
import { OPERATOR_COMMANDS } from './runner-operator-commands.ts';
import { runReleaseCommand } from './runner-run.ts';
import { VERIFICATION_COMMANDS } from './runner-verification-commands.ts';

/** Every command the runner names; anything else is a release run. */
const COMMANDS: ReadonlyMap<string, RunnerCommand> = new Map<string, RunnerCommand>([
  ...Object.entries(OPERATOR_COMMANDS),
  ...Object.entries(INSPECTION_COMMANDS),
  ...Object.entries(VERIFICATION_COMMANDS),
  ['gate', runGate],
  ['gc', runGc],
  ['manual-rollback', runManualRollback],
]);

/**
 * Whether the engine answers `name`: a command of its own, or one of the release runs a node starts
 * (`auto`, `rollback`, …). Anything else reaching the engine is a typing error, not a release run.
 */
export function isReleaseEngineCommand(name: string): boolean {
  return COMMANDS.has(name) || ReleaseCommandSchema.safeParse(name).success;
}

export async function runReleaseEngineCli(
  project: ReleaseProject,
  projectRoot: string,
  args: string[],
  capabilities: RunnerContext['capabilities'] = {},
): Promise<void> {
  const command = args[0] === undefined ? undefined : COMMANDS.get(args[0]);
  try {
    const inspectedProject =
      args[0] &&
      args[0] !== 'lock-wait-seconds' &&
      Object.hasOwn(INSPECTION_COMMANDS, args[0])
        ? await projectWithNodeRuntimeRoot(project, {}, capabilities.targetRoot)
        : project;
    await withReleaseUmask(() =>
      (command ?? runReleaseCommand)({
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
