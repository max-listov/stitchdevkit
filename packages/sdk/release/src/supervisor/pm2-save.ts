import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCaptureInput,
} from '../engine/command.ts';
import { pm2CliEnvironment } from './pm2-home.ts';
import { protectPm2PrivateState } from './pm2-private-state.ts';

/**
 * The one `pm2 save` command line of the engine: PM2's own CLI environment (`pm2CliEnvironment`)
 * and nothing else, bounded by the stage query deadline, its output captured for the refusal.
 *
 * Always `--force`: without it PM2 skips a save when it manages no process and exits zero
 * (measured on PM2 7.0.3), so the dump keeps a process the engine has just removed and the next
 * `pm2 resurrect` starts it again. Forced, the dump is what PM2 holds now, the empty list included.
 */
export function pm2SaveCommand(
  cwd: string,
  environment: Readonly<Record<string, string | undefined>>,
): StageCaptureInput {
  return {
    command: 'pm2',
    args: ['save', '--force'],
    cwd,
    env: { ...environment },
    envPolicy: 'captured',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  };
}

/** A save PM2 did not complete is a refusal that names what PM2 said. */
export function refuseFailedPm2Save(result: CapturedCommand): void {
  if (result.exitCode !== 0)
    throw new Error(
      `pm2-save-refused: pm2 save exited ${result.exitCode}: ${result.stderr}`,
    );
}

/**
 * The one way the engine writes PM2's dump, which carries every saved app's environment and so the
 * private values PM2 started them with.
 *
 * PM2 writes the dump with the umask of the saving process (measured: `0644` under `022`), so the
 * home is closed before the write — no other account can reach the new file while it exists — and
 * the dump and its backup are closed after it.
 */
export async function savePm2Dump(cwd: string): Promise<void> {
  const environment = pm2CliEnvironment();
  await protectPm2PrivateState(environment);
  try {
    refuseFailedPm2Save(await runStageCommand(pm2SaveCommand(cwd, environment)));
  } finally {
    await protectPm2PrivateState(environment);
  }
}
