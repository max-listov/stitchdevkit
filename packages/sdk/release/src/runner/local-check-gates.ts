import { randomUUID } from 'node:crypto';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { operatorLine } from '../engine/command-output.ts';
import { orderReleaseGates } from '../plan/component-plan.ts';
import {
  type ComponentReleasePlan,
  ComponentReleasePlanSchema,
} from '../plan/component-plan-contract.ts';
import { runEveryReleaseGate } from '../plan/gate-execution.ts';
import { executeDirectSourceGateRun } from '../transports/direct-gate-evidence.ts';

/** The ids of the gates the project declares `execution: 'source'`. */
export function sourceGateIds(project: RepositoryReleaseProject): string[] {
  return Object.entries(project.componentCommands?.gates ?? {})
    .filter(([, gate]) => gate.execution === 'source')
    .map(([id]) => id);
}

/** A plan naming every source gate, in their dependency order, and nothing else. */
export function everySourceGatePlan(
  project: RepositoryReleaseProject,
  gates: readonly string[],
): ComponentReleasePlan {
  return ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind: 'full',
    reason: 'release check of every source gate',
    changedPaths: [],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: [],
    gates: orderReleaseGates([...gates], project.componentCommands?.gates ?? {}),
    builds: [],
    outputs: [],
    reusedOutputs: [],
    processes: [],
    processOutputs: {},
    probes: [],
    databaseImpact: false,
  });
}

/**
 * Run every gate of the check, and on a clean tree run the source gates on the bench a deploy runs
 * them on, so a release of this tree counts the run instead of running them again.
 *
 * A source gate's verdict depends on the committed tree and the toolchain only, so the bench — a
 * fresh clone of HEAD with its own install — proves it as the deploy would, and records the green
 * run where the deploy looks (`findSourceGateProof`). The target gates run in the check's
 * candidate as before, with the source gates counted as their completed prerequisites. A dirty
 * tree is no commit a release can name: every gate runs in the candidate, and nothing is recorded.
 */
export async function runLocalCheckGates(input: {
  project: RepositoryReleaseProject;
  ownerRoot: string;
  candidate: string;
  head: string;
  dirty: { trackedChanges: number; untrackedFiles: number } | null;
  localStateRoot: string;
  env: Record<string, string>;
  signal?: AbortSignal;
}): Promise<void> {
  const sourceGates = sourceGateIds(input.project);
  if (sourceGates.length === 0 || input.dirty) {
    if (sourceGates.length > 0 && input.dirty)
      operatorLine(
        `→ source gates: run in the check's candidate; nothing is recorded for a release, because the tree is dirty (tracked=${input.dirty.trackedChanges} untracked=${input.dirty.untrackedFiles})`,
      );
    await runEveryReleaseGate({
      project: input.project,
      projectRoot: input.candidate,
      env: input.env,
      disableBunAutoInstall: true,
    });
    return;
  }
  operatorLine(
    '→ source gates: run on the release bench, so a release of this tree counts them',
  );
  await executeDirectSourceGateRun({
    project: input.project,
    projectRoot: input.ownerRoot,
    sha: input.head,
    plan: everySourceGatePlan(input.project, sourceGates),
    stateRoot: input.localStateRoot,
    runId: `release-check-${randomUUID()}`,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  await runEveryReleaseGate({
    project: input.project,
    projectRoot: input.candidate,
    env: input.env,
    disableBunAutoInstall: true,
    executing: 'target',
    completedGates: sourceGates,
  });
}
