import { inspectLocalSupersededVersion } from '../product/product-superseded-state.ts';

/** The node's half of `apps deployment-superseded`: the same judgement a local release makes. */
export async function readDeploymentSuperseded(input: {
  deploymentRoot: string;
  registryFile: string;
  unitId: string;
  version: string;
  sha: string;
}) {
  return inspectLocalSupersededVersion({ runtimeRoot: input.deploymentRoot, ...input });
}
