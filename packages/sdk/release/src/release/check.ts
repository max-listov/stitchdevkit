import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { operatorLine } from '../engine/command-output.ts';
import { runLocalReleaseCheck } from '../runner/local-check.ts';
import { runPreDeployChecks } from '../runner/pre-deploy-check.ts';
import { readExecutionCapability } from '../system/execution-capability.ts';
import { checkNodeDirectories } from './check-node-directories.ts';
import {
  type ReadDeploymentBindingOptions,
  ReleaseNodeBindingRefusal,
  readDeploymentBinding,
} from './project-node-binding.ts';

/** What `check --help` prints: what the check runs, in its order, and what it never does. */

/**
 * `release:check`, whichever runner form a project uses.
 *
 * What a deploy refuses only after its tag is published, and then the local check. The first reads
 * the tree in seconds and the second builds a candidate in minutes, so a missing release note or an
 * incomplete passport is said before the build rather than after it: a project's gate once spent
 * seven minutes reaching a changelog summary it could have refused at once. Both runner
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
  /** Where this machine keeps its deployment bindings; the machine's own by default. */
  binding?: ReadDeploymentBindingOptions;
}): Promise<void> {
  await runPreDeployChecks(input);
  const directories = await checkNodeDirectories({
    project: input.project,
    projectRoot: input.projectRoot,
    ...(input.binding ? { binding: input.binding } : {}),
  });
  if (directories !== null) operatorLine(directories);
  await (input.localCheck ?? runLocalReleaseCheck)({
    project: input.project,
    projectRoot: input.projectRoot,
    buildFrame: 'node',
  });
  operatorLine(await capabilityScope(input.project, input.binding));
  operatorLine(
    JSON.stringify({
      executionCapability: await readExecutionCapability({ project: input.project }),
    }),
  );
}

/**
 * Whose capability the line below is. It is always this host's, and a check runs where the operator
 * stands, which for a deployment bound to a node is usually not that node: a check on a workstation
 * read `sourceBuild refused` for a project its node builds, and the line read as a refusal of the
 * release. The binding names the node; nothing guesses whether it is this one.
 */
async function capabilityScope(
  project: RepositoryReleaseProject,
  options: ReadDeploymentBindingOptions | undefined,
): Promise<string> {
  const identity = resolveReleaseObservationIdentity(project);
  if (!identity)
    return "→ execution capability below is this host's; the project declares no deployment";
  const target = `${identity.projectId}/${identity.environment}`;
  try {
    const { node } = await readDeploymentBinding(identity, options ?? {});
    return `→ execution capability below is this host's; ${target} is bound to node ${node}, which builds the release, and devkit deploy reads that node's capability there`;
  } catch (error) {
    // tolerates: a deployment not bound on this machine yet; the check still says what this host carries, and an invalid binding is refused as deploy refuses it.
    if (
      error instanceof ReleaseNodeBindingRefusal &&
      error.code === 'deployment-binding-missing'
    )
      return `→ execution capability below is this host's; ${target} is bound to no node on this machine yet`;
    throw error;
  }
}
