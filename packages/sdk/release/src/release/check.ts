import type { ReleaseProject } from '../contract/project.ts';
import { runLocalReleaseCheck } from '../runner/local-check.ts';
import { runPreDeployChecks } from '../runner/pre-deploy-check.ts';
import { readExecutionCapability } from '../system/execution-capability.ts';

/**
 * `release:check`, whichever runner form a project uses.
 *
 * The local check and then what a deploy refuses only after its tag is published. Both runner
 * forms reach this one function: a check that asked the second half only of projects declared
 * through `runReleaseProjectCommand` let a project with its own runner reach the tag with a
 * passport or a runtime program the deploy then refused.
 *
 * It ends by saying what this host can carry of the release, on one line: a source build or an
 * artifact delivery, and how firmly each resource is held. It reports and does not refuse, because
 * a check runs on a machine that need not be the one the deploy executes on.
 */
export async function runReleaseCheck(input: {
  project: ReleaseProject;
  projectRoot: string;
  /** The runner a deploy packages: the one executing this check. */
  runnerEntrypoint: string;
  localCheck?: (check: {
    project: ReleaseProject;
    projectRoot: string;
    buildFrame: 'node';
  }) => Promise<unknown>;
}): Promise<void> {
  await (input.localCheck ?? runLocalReleaseCheck)({
    project: input.project,
    projectRoot: input.projectRoot,
    buildFrame: 'node',
  });
  await runPreDeployChecks(input);
  console.log(
    JSON.stringify({
      executionCapability: await readExecutionCapability({ project: input.project }),
    }),
  );
}
