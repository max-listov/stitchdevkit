import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import { pm2CliEnvironment } from '../supervisor/pm2-home.ts';
import { savePm2Dump } from '../supervisor/pm2-save.ts';
import { readApps } from './pm2-inspection.ts';

/** What PM2 reports for an app it no longer runs: it gave up restarting it, or it was stopped. */
const NOT_RUNNING = new Set(['stopped', 'errored']);

/**
 * Remove the registrations of this release's own candidates that PM2 no longer runs, after an
 * activation that failed before it completed.
 *
 * A candidate that crashed until PM2 gave up stays registered as a stopped row of a generation
 * that never served. Left there it is the predecessor of the next release, and one whose
 * generation declares a stop policy can never prove a clean stop, so every later release of the
 * deployment refuses before it starts anything. The activation that started it is the one party
 * that knows the row is its own and never became ready: it removes the row while it still knows,
 * and the next release starts the process afresh. Only rows of this release (its SHA and root)
 * that PM2 reports as not running are touched; a live candidate is left for the operator to read.
 * The removal proves no clean stop of what the candidate may have started: the engine asks for it
 * only while no candidate of the release was ever judged ready. The dump is saved after it, so a
 * `pm2 resurrect` does not bring the removed row back.
 */
export async function retireStoppedPm2Candidates(
  context: ReleaseProcessContext,
  input: { processes: readonly string[] },
): Promise<string[]> {
  const retired = (await readApps(context.project))
    .filter(
      (app) =>
        input.processes.includes(app.name) &&
        app.pm2_env.DEVKIT_RELEASE_SHA === context.sha &&
        app.pm2_env.DEVKIT_RELEASE_ROOT === context.releaseRoot &&
        NOT_RUNNING.has(app.pm2_env.status) &&
        app.pid <= 0,
    )
    .map((app) => app.name)
    .sort();
  if (retired.length === 0) return [];
  await runStageCommand({
    command: 'pm2',
    args: ['delete', ...retired],
    cwd: context.stateRoot,
    env: pm2CliEnvironment(),
    envPolicy: 'captured',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await savePm2Dump(context.stateRoot);
  return retired;
}
