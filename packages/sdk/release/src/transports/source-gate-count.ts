import { gateToolIdentity } from '../../../src/gate-attestation.ts';
import {
  measureSourceGate,
  type SourceGateOperation,
} from '../build/source-gate-timing.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import type { RetiredDeploymentHandoff } from '../deployment/retired-handoff.ts';
import { operatorLine } from '../engine/command-output.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import { exactSourceDigest, type ReusedSourceGateRun } from './direct-gate-evidence.ts';
import {
  describeSourceGateProofLookup,
  findSourceGateProof,
  type SourceGateProofLookup,
} from './source-gate-proof.ts';

/**
 * The source gates of this release counted from a green run of the same tree, or null when they
 * have to run. Either way one line says which, and why not when not: the record is looked up,
 * never assumed, and anything short of a match runs the gates as before.
 *
 * A retired deployment that hands its state to the gates makes them read something besides the
 * tree, so such a release always runs them.
 */
export async function countedSourceGateRun(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  sha: string;
  plan: ComponentReleasePlan;
  stateRoot: string;
  retiredHandoff?: RetiredDeploymentHandoff | null | undefined;
  onTiming?: (timing: ReusedSourceGateRun['timing']) => void;
}): Promise<ReusedSourceGateRun | null> {
  const startedAt = new Date();
  const operations: SourceGateOperation[] = [];
  const lookup = await measureSourceGate(
    operations,
    'proof-lookup',
    async (): Promise<SourceGateProofLookup> =>
      input.retiredHandoff
        ? {
            status: 'miss',
            reason: 'a retired deployment hands its state to the gates',
          }
        : findSourceGateProof({
            stateRoot: input.stateRoot,
            project: input.project,
            repositoryRoot: input.projectRoot,
            sha: input.sha,
            plan: input.plan,
          }),
    (found) =>
      found.status === 'reused' ? `counted ${found.proof.runId}` : found.reason,
  );
  operatorLine(describeSourceGateProofLookup(lookup));
  if (lookup.status === 'miss') return null;
  const sourceDigest = await measureSourceGate(operations, 'source-digest', () =>
    exactSourceDigest({ repositoryRoot: input.projectRoot, sha: input.sha }),
  );
  const finishedAt = new Date();
  const timing: ReusedSourceGateRun['timing'] = {
    id: 'source-gates',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    operations,
  };
  input.onTiming?.(timing);
  return {
    gates: [...lookup.proof.gates],
    timing,
    sourceDigest,
    toolIdentity: gateToolIdentity(),
    reused: lookup.proof,
  };
}
