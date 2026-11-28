import type { ReleaseAvailabilityEvidence } from '../../../src/release-availability.ts';
import {
  type ReleasePublicSummary,
  type ReleaseTransition,
  type ReleaseTransitionComponent,
  ReleaseTransitionSchema,
} from '../../../src/release-transition.ts';

interface ReleaseTransitionFacts {
  invocationId: string;
  command: 'deploy' | 'rollback';
  status: 'succeeded' | 'failed' | 'rejected' | 'no-op';
  /** The release this run was about. */
  sha: string;
  failedStage: string | null;
  summary: ReleasePublicSummary;
  serviceAvailability: ReleaseAvailabilityEvidence;
  /** What each process was told to do; `skip` means it kept its binding. */
  processActions: Readonly<Record<string, 'reconcile' | 'reload' | 'skip'>>;
  /** The release each process served before the run, where the node reported it. */
  processBeforeSha: Readonly<Record<string, string>>;
  processAfterSha?: Readonly<Record<string, string>>;
  activationKnownAbsent?: boolean;
  activationObserved?: boolean;
  recovery?: 'not-needed' | 'rolled-back' | 'manual-required' | 'unavailable' | null;
  /** Which component owns which process, as the project declared it once. */
  components: readonly { id: string; processes: readonly string[] }[];
  /** What `current` named before and after the run, read from the node. */
  servingBefore: string | null;
  servingAfter: string | null;
  /** A release's product version, from the node's publication registry. */
  versionOf: (sha: string | null) => string | null;
  at: Date;
}

/**
 * The transition a release made, from facts the release already holds.
 *
 * A component is switched when this run activated the release and told one of
 * its processes to take the new build. One that was not switched has the same
 * version before and after, and says so, instead of borrowing the product's.
 */
export function buildReleaseTransition(facts: ReleaseTransitionFacts): ReleaseTransition {
  const activated =
    facts.activationObserved === true ||
    Object.values(facts.processAfterSha ?? {}).includes(facts.sha) ||
    (facts.status === 'succeeded' &&
      facts.servingAfter === facts.sha &&
      facts.servingBefore !== facts.sha);
  const outcome =
    facts.status === 'succeeded'
      ? 'verified'
      : facts.status === 'failed'
        ? 'failed'
        : facts.status;
  /* Maintenance stops the predecessor before activation; its link alone does not say it serves. */
  const predecessorUnchanged =
    facts.activationKnownAbsent === true &&
    facts.recovery !== 'manual-required' &&
    facts.recovery !== 'unavailable' &&
    (facts.servingAfter === null || facts.servingAfter === facts.servingBefore);
  const impact =
    outcome === 'verified'
      ? activated
        ? 'new-version-serving'
        : 'nothing-changed'
      : outcome === 'failed'
        ? predecessorUnchanged
          ? facts.servingBefore === null
            ? 'nothing-changed'
            : 'previous-version-serving'
          : facts.servingAfter === null
            ? 'unknown'
            : facts.servingAfter === facts.sha && facts.servingBefore !== facts.sha
              ? 'new-version-serving-unverified'
              : facts.recovery === 'rolled-back'
                ? 'previous-version-serving'
                : 'unknown'
        : 'nothing-changed';
  const touched = (process: string): boolean => {
    const action = facts.processActions[process];
    return action === 'reconcile' || action === 'reload';
  };
  const components: ReleaseTransitionComponent[] = facts.components.map((component) => {
    const afterObserved = component.processes.map(
      (process) => facts.processAfterSha?.[process],
    );
    const switched = afterObserved.some((sha) => sha === facts.sha)
      ? true
      : afterObserved.every((sha) => sha !== undefined) || predecessorUnchanged
        ? false
        : facts.status === 'succeeded'
          ? activated && component.processes.some(touched)
          : null;
    const beforeSha =
      component.processes
        .map((process) => facts.processBeforeSha[process])
        .find((sha) => sha !== undefined) ?? facts.servingBefore;
    const distinctAfter = new Set(afterObserved.filter((sha) => sha !== undefined));
    const afterSha =
      distinctAfter.size > 1
        ? null
        : facts.recovery === 'rolled-back'
          ? beforeSha
          : (afterObserved.find((sha) => sha !== undefined) ??
            (switched === true ? facts.sha : switched === false ? beforeSha : null));
    return {
      id: component.id,
      switched,
      before: { sha: beforeSha, version: facts.versionOf(beforeSha) },
      after: { sha: afterSha, version: facts.versionOf(afterSha) },
    };
  });
  const stages: ReleaseTransition['stages'] = [];
  if (activated) stages.push('activated');
  if (outcome === 'verified') stages.push('verified');
  if (outcome === 'failed') {
    /* Activated by this run and serving the previous release again: recovered. */
    const recovered = activated && facts.recovery === 'rolled-back';
    stages.push(recovered ? 'rolled-back' : 'failed');
  }
  return ReleaseTransitionSchema.parse({
    schema: 'release-transition/v4',
    invocationId: facts.invocationId,
    command: facts.command,
    outcome,
    impact,
    failedStage: outcome === 'failed' ? facts.failedStage : null,
    summary: facts.summary,
    serviceAvailability: facts.serviceAvailability,
    product: {
      before: facts.versionOf(facts.servingBefore),
      after: facts.versionOf(
        facts.servingAfter ?? (predecessorUnchanged ? facts.servingBefore : null),
      ),
    },
    components,
    stages,
    at: facts.at.toISOString(),
  });
}
