import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import type { ComponentReleasePlan } from '../../plan/component-plan-contract.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../command.ts';
import { operatorLine } from '../command-output.ts';
import { RehearsalReceiptSchema } from '../evidence-schema.ts';
import { pathExists, type ReleaseLayout } from '../layout.ts';
import { readGitWorktreeInventory } from '../worktree-inventory.ts';
import { PrebuiltCandidateUnusable } from './prebuilt-candidate.ts';

export class CandidateBoundaryDrift extends Error {
  constructor(field: string) {
    super(`candidate-runtime-boundary-drifted: ${field}`);
    this.name = 'CandidateBoundaryDrift';
  }
}

export async function assertRetainedCandidateBoundary(
  layout: { rehearsalReceiptPath: string },
  boundary:
    | {
        migrationFingerprint: string | null;
        databaseTransition: unknown;
        requirements: unknown;
      }
    | undefined,
): Promise<void> {
  if (!boundary) return;
  if (!(await pathExists(layout.rehearsalReceiptPath))) return;
  const receipt = RehearsalReceiptSchema.parse(
    JSON.parse(await readFile(layout.rehearsalReceiptPath, 'utf8')),
  );
  if (receipt.migrationFingerprint !== boundary.migrationFingerprint) {
    throw new CandidateBoundaryDrift('migrationFingerprint');
  }
  if (
    canonicalJson(receipt.databaseTransition ?? null) !==
    canonicalJson(boundary.databaseTransition ?? null)
  ) {
    throw new CandidateBoundaryDrift('databaseTransition');
  }
  if (canonicalJson(receipt.requirements) !== canonicalJson(boundary.requirements)) {
    throw new CandidateBoundaryDrift('requirements');
  }
}

export class CandidatePlanMismatch extends Error {
  constructor(missing: readonly string[]) {
    super(
      `candidate-sealed-for-a-narrower-plan: ${missing.join(', ')}. This plan requires them to be built from the candidate's own sources; the candidate carried them over from the previous release instead, because it was sealed for a plan that skipped them.`,
    );
    this.name = 'CandidatePlanMismatch';
  }
}

export function assertCandidateCoversPlan(
  builtOutputs: readonly string[],
  plan: ComponentReleasePlan | null | undefined,
): void {
  const built = new Set(builtOutputs);
  const missing = builtOutputsOf(plan).filter((output) => !built.has(output));
  if (missing.length > 0) throw new CandidatePlanMismatch(missing);
}

/**
 * A candidate that cannot serve this plan may only be replaced when nothing is
 * standing on it.
 *
 * Two causes reach this point and they are not the same sentence: build inputs
 * that moved under a prepared candidate, and a candidate sealed for a plan
 * narrower than the one now being run. Reporting the first for both sent a
 * reader looking for a changed input that had not changed.
 */
export function assertCandidateIsReplaceable(
  error: unknown,
  state: { bound: boolean },
): void {
  if (!state.bound) return;
  throw new Error(
    error instanceof CandidatePlanMismatch
      ? 'Candidate was sealed for a narrower plan and cannot be re-prepared under an active or process-bound release'
      : error instanceof CandidateBoundaryDrift
        ? 'Candidate runtime boundary drifted and cannot be re-prepared under an active or process-bound release'
        : 'External build inputs changed for an active or process-bound release',
    { cause: error },
  );
}

/**
 * Remove the candidate and the registration that outlives it.
 *
 * A worktree removed while its directory is already gone leaves the
 * registration behind, and the next `worktree add` for the same path exits 128.
 * That state is reachable by an operator who deleted the candidate by hand —
 * which was, until the plan mismatch became a refusal, the only way out of it —
 * so the recovery has to survive the shape its own absence used to produce
 * rather than turn it into the next failure.
 */
export async function discardCandidate(
  layout: ReleaseLayout,
  sha: string,
  error: unknown,
): Promise<void> {
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'remove', '--force', layout.releaseRoot],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'prune'],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  operatorLine(
    error instanceof CandidatePlanMismatch
      ? `→ re-preparing candidate sealed for a narrower plan: ${sha}`
      : error instanceof CandidateBoundaryDrift
        ? `→ re-preparing candidate whose runtime boundary drifted (${error.message}): ${sha}`
        : error instanceof PrebuiltCandidateUnusable
          ? `→ re-preparing prewarmed candidate (${error.message}): ${sha}`
          : `→ invalidated stale candidate: ${sha}`,
  );
}

export function builtOutputsOf(plan: ComponentReleasePlan | null | undefined): string[] {
  if (!plan) return [];
  const reused = new Set(plan.reusedOutputs);
  const outputs = new Set(plan.outputs);
  if (plan.builds.length > 0) {
    for (const process of plan.processes) {
      for (const output of plan.processOutputs[process] ?? []) outputs.add(output);
    }
  }
  const selected = new Set(plan.selection ? plan.outputs : []);
  return [...outputs]
    .filter((output) => selected.has(output) || !reused.has(output))
    .sort();
}

export async function pruneStaleReleaseRegistration(
  layout: ReleaseLayout,
): Promise<void> {
  // tolerates: a worktree list that cannot be read; pruning a stale registration is a courtesy, and the registration stays for the next run.
  const inventory = await readGitWorktreeInventory(layout.repositoryRoot).catch(
    () => null,
  );
  const registered = inventory?.get(path.resolve(layout.releaseRoot));
  if (!registered?.prunable) return;
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'prune'],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  operatorLine('→ pruned a release registration whose directory was removed by hand');
}
