import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { runLocalReleaseCheck } from '../runner/local-check.ts';
import { runPreDeployChecks } from '../runner/pre-deploy-check.ts';
import { readExecutionCapability } from '../system/execution-capability.ts';

/** What `check --help` prints: what the check runs, in its order, and what it never does. */
export const RELEASE_CHECK_USAGE = [
  'Usage: check',
  '',
  'Proves the working tree as a release candidate before anything is tagged or deployed:',
  '  1. a candidate of the working tree, tracked changes and untracked files included, in an',
  '     isolated dependency tree: its install, every declared gate and every declared build,',
  "     in the node's build frame when this process can open it;",
  '  2. what a deploy refuses only after its tag is published: files the node reads that no',
  '     commit holds, the passport, the packaging of the runner, the product version with its',
  '     release notes, and the migrations the release brings;',
  '  3. one line saying what this host can carry of the release.',
  '',
  'It takes no options. It tags, pushes and deploys nothing; staged changes stay as they are.',
].join('\n');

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
  project: RepositoryReleaseProject;
  projectRoot: string;
  /** The runner a deploy packages: the one executing this check. */
  runnerEntrypoint: string;
  /** Present when that runner is the one DevKit generates from the declaration. */
  generatedRunner?: ReleaseDeployConfig['generatedRunner'];
  localCheck?: (check: {
    project: RepositoryReleaseProject;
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
