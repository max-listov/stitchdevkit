import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { bindReleaseProject } from '../../src/contract/project.ts';
import { readThisNodeDeploymentFacts } from '../../src/deployment/node-facts.ts';
import { runReleaseCommand } from '../../src/runner/runner-run.ts';
import { portableVariant } from './portable-project.ts';

/*
 * A runner started on the node `DEVKIT_NODE_ROOT` names, handed a project the release machine bound
 * to what the node under `argv[2]` answered. Run as its own process, so the node root is the
 * process's and no test assigns to the environment.
 */
const [elsewhere] = Bun.argv.slice(2);
if (elsewhere === undefined) throw new Error('usage: runner-bound-elsewhere <node root>');
const DEPLOYMENT: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'> = {
  deploymentId: 'primary',
  environment: 'production',
};
const declared = portableVariant({ deployment: DEPLOYMENT });
const identity: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: declared.id,
  ...DEPLOYMENT,
};
const answer = await readThisNodeDeploymentFacts({
  identity,
  environmentLink: declared.environmentLink,
  targetRoot: elsewhere,
});
await runReleaseCommand({
  project: bindReleaseProject(declared, answer.facts),
  projectRoot: process.cwd(),
  args: ['prewarm', '--sha', 'a'.repeat(40), '--node-runtime-base', answer.appsRoot],
  capabilities: {},
});
