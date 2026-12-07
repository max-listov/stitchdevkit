import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import type { ProcessStopEvidence } from '../process/process-activation-stop.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import {
  type RuntimeGeneration,
  RuntimeGenerationSchema,
} from '../runtime/generation-contract.ts';
import { readAuthenticatedPm2PredecessorBinding } from './pm2-predecessor-binding.ts';
import { readPm2StopPolicyRetirement } from './pm2-stop-policy-retirement-store.ts';

/**
 * Adopted runtime-state paths for a live predecessor whose stop-policy adoption has not yet been
 * retired. Fail-closed on corrupt retirement state: never catches errors from the retirement store.
 */
export async function adoptedRuntimeStatePathsForPredecessor(
  context: ReleaseProcessContext,
  name: string,
  generation: RuntimeGeneration,
): Promise<readonly string[] | undefined> {
  const adoption = (
    context.project.processActivation.predecessorStopPolicyAdoptions ?? []
  ).find(
    (entry) =>
      entry.processName === name &&
      entry.sha === generation.sha &&
      entry.generationDigest === generation.digest &&
      (entry.adoptedRuntimeStatePaths?.length ?? 0) > 0,
  );
  if (!adoption?.adoptedRuntimeStatePaths?.length) return undefined;
  const retired = await readPm2StopPolicyRetirement(context, adoption);
  if (retired !== null) return undefined;
  return adoption.adoptedRuntimeStatePaths;
}

/** Authenticates a PM2 predecessor binding, honoring non-retired `adoptedRuntimeStatePaths` when declared. */
export async function readAuthenticatedPm2PredecessorForContext(
  context: ReleaseProcessContext,
  name: string,
  generation: RuntimeGeneration,
) {
  const adoptedRuntimeStatePaths = await adoptedRuntimeStatePathsForPredecessor(
    context,
    name,
    generation,
  );
  return readAuthenticatedPm2PredecessorBinding(
    name,
    generation,
    adoptedRuntimeStatePaths ? { adoptedRuntimeStatePaths } : undefined,
  );
}

/** The predecessor's own contract wins. An adoption is exact, independently authenticated evidence. */
export async function resolvePm2StopPolicies(input: {
  context: ReleaseProcessContext;
  names: readonly string[];
  snapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
}): Promise<Record<string, ProcessStopEvidence['policy']>> {
  const policies: Record<string, ProcessStopEvidence['policy']> = {};
  const adoptions =
    input.context.project.processActivation.predecessorStopPolicyAdoptions ?? [];
  for (const name of input.names) {
    const snapshot = input.snapshots[name];
    const generation = snapshot?.runtimeGeneration;
    const adoption = adoptions.find((entry) => entry.processName === name);
    const retired = adoption
      ? await readPm2StopPolicyRetirement(input.context, adoption)
      : null;
    if (
      retired &&
      generation &&
      (generation.sha === adoption?.sha ||
        generation.digest === adoption?.generationDigest)
    )
      throw new Error(`pm2-stop-policy-adoption-retired-predecessor: ${name}`);
    if (
      adoption &&
      !retired &&
      (!generation ||
        generation.sha !== adoption.sha ||
        generation.digest !== adoption.generationDigest)
    ) {
      throw new Error(`pm2-stop-policy-adoption-mismatch: ${name}`);
    }
    if (
      adoption &&
      !retired &&
      generation?.process.stopExitPolicy &&
      canonicalJson(generation.process.stopExitPolicy) !== canonicalJson(adoption.policy)
    ) {
      throw new Error(`pm2-stop-policy-adoption-conflict: ${name}`);
    }
    if (retired && !generation?.process.stopExitPolicy)
      throw new Error(`pm2-stop-policy-adoption-mismatch: ${name}`);
    const policy =
      generation?.process.stopExitPolicy ?? (retired ? undefined : adoption?.policy);
    if (!policy) continue;
    if (
      !generation ||
      !snapshot?.definitionCanonical ||
      snapshot.pid <= 0 ||
      snapshot.status !== 'online' ||
      (retired &&
        (generation.stateRoot !== retired.scope.stateRoot ||
          generation.releaseRoot !== snapshot.releaseRoot ||
          generation.sha !== snapshot.releaseSha ||
          generation.process.name !== name ||
          generation.releaseRoot !==
            path.join(retired.scope.runtimeRoot, 'releases', generation.sha)))
    ) {
      throw new Error(`pm2-stop-policy-generation-unproven: ${name}`);
    }
    try {
      await readAuthenticatedPm2PredecessorBinding(
        name,
        RuntimeGenerationSchema.parse(generation),
        adoption && !retired && adoption.adoptedRuntimeStatePaths?.length
          ? { adoptedRuntimeStatePaths: adoption.adoptedRuntimeStatePaths }
          : undefined,
      );
    } catch (cause) {
      throw new Error(`pm2-stop-policy-bytes-unproven: ${name}`, { cause });
    }
    policies[name] = {
      source:
        adoption && !generation.process.stopExitPolicy
          ? 'predecessor-adoption'
          : 'generation',
      generationDigest: generation.digest,
      contract: policy,
    };
  }
  for (const adoption of adoptions) {
    if (
      !getReleaseProcesses(input.context.project).some(
        (process) => process.name === adoption.processName,
      )
    ) {
      throw new Error(`pm2-stop-policy-process-unknown: ${adoption.processName}`);
    }
  }
  return policies;
}
