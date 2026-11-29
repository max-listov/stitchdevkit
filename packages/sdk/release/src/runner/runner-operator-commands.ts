import { GitShaSchema } from '../../../src/index.ts';
import { discardReleaseCandidate } from '../artifact/candidate-discard.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../engine/layout.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import { recoverUnsettledActivation } from '../engine/settle-unsettled.ts';
import { runReleaseCheck } from '../release/check.ts';
import { explainReleaseProject } from '../release/project-explain.ts';
import { readExecutionCapability } from '../system/execution-capability.ts';
import type { RunnerCommand } from './runner-command.ts';
import { runDatabaseMaintenanceRecoveryCli } from './runner-database-maintenance-recovery.ts';
import {
  readDeploymentReservationRecoveryCli,
  runDeploymentReservationRecoveryCli,
} from './runner-deployment-reservation-recovery.ts';
import { withRunnerNodeRunPlace } from './runner-run-place.ts';

/** The commands an operator runs by hand against a project, rather than a node reading a runtime root. */
export const OPERATOR_COMMANDS: Readonly<Record<string, RunnerCommand>> = {
  'read-deployment-reservation-recovery': ({ project, args }) =>
    readDeploymentReservationRecoveryCli(project, args.slice(1)),
  'recover-deployment-reservations': ({ project, args }) =>
    runDeploymentReservationRecoveryCli(project, args.slice(1)),
  'recover-database-maintenance': ({ project, args }) =>
    runDatabaseMaintenanceRecoveryCli(project, args.slice(1)),
  explain: async ({ project }) => {
    console.log(
      explainReleaseProject(project, await readExecutionCapability({ project })),
    );
  },
  /*
   * Removing a prepared candidate nothing stands on, as a command rather than
   * as `rm -rf` on a production release root. A release that failed during
   * activation used to leave a generation the engine would not replace and no
   * message could name a way out of, so every refusal that mentioned it was
   * asking an operator to delete a path by hand — with no check that the
   * generation was idle, and no record that it had gone.
   */
  'discard-candidate': async ({ project, args }) => {
    const sha = args[2];
    if (args.length !== 3 || args[1] !== '--sha' || !sha) {
      throw new Error('Usage: discard-candidate --sha <40-hex SHA>');
    }
    const result = await discardReleaseCandidate(
      ReleaseOptionsSchema.parse({
        command: 'verify',
        sha: GitShaSchema.parse(sha),
        project,
      }),
    );
    console.log(JSON.stringify({ discardCandidate: result }));
    if (result.status === 'refused') process.exitCode = 1;
  },
  'recover-unsettled-activation': async ({ project, args }) => {
    let sha: string | undefined;
    for (let index = 1; index < args.length; index += 1) {
      const flag = args[index];
      if (flag === '--sha') {
        const value = args[index + 1];
        if (!value || sha !== undefined) {
          throw new Error('Usage: recover-unsettled-activation [--sha <40-hex SHA>]');
        }
        sha = GitShaSchema.parse(value);
        index += 1;
        continue;
      }
      throw new Error('Usage: recover-unsettled-activation [--sha <40-hex SHA>]');
    }
    const targetSha =
      sha ??
      (await getActiveReleaseSha(
        createReleaseLayout(
          ReleaseOptionsSchema.parse({
            command: 'verify',
            sha: '0'.repeat(40),
            project,
          }),
        ),
      ));
    if (!targetSha) {
      throw new Error('No active release is serving; specify --sha or deploy first.');
    }
    const result = await recoverUnsettledActivation(
      ReleaseOptionsSchema.parse({
        command: 'verify',
        sha: targetSha,
        project,
      }),
    );
    console.log(JSON.stringify({ recoverUnsettledActivation: result }));
    if (result.status === 'refused' || result.status === 'refused-unhealthy') {
      process.exitCode = 1;
    }
  },
  check: async ({ project, projectRoot, args, capabilities }) => {
    if (args.length !== 1) throw new Error('check accepts no options');
    const runnerEntrypoint = capabilities.runnerEntrypoint ?? Bun.main;
    await withRunnerNodeRunPlace({
      projectId: project.id,
      command: 'release-check',
      args,
      runnerEntrypoint,
      action: () =>
        runReleaseCheck({
          project,
          projectRoot,
          runnerEntrypoint,
        }),
    });
  },
};
