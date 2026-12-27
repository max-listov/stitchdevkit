import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ComponentReleasePlan } from '../plan/component-plan-contract.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import type { ReleaseVerification } from './evidence-schema.ts';

/** A latest report is associated only with the exact fresh verification interval. */
export function releaseVerificationMismatch(
  receipt: {
    sha: string;
    plan: ComponentReleasePlan;
    processActivation: ProcessActivationEvidence | null;
    freshVerification: { startedAt: string; finishedAt: string };
  },
  report: ReleaseVerification,
): string | null {
  if (report.sha !== receipt.sha) return 'verification SHA differs from lifecycle SHA';
  if (report.logWindow !== 'activation') return 'verification is not activation evidence';
  const verifiedAt = Date.parse(report.verifiedAt);
  if (
    verifiedAt < Date.parse(receipt.freshVerification.startedAt) ||
    verifiedAt > Date.parse(receipt.freshVerification.finishedAt)
  ) {
    return 'verification is outside the lifecycle fresh verification interval';
  }
  if (canonicalJson(report.plan) !== canonicalJson(receipt.plan)) {
    return 'verification plan differs from lifecycle plan';
  }
  if (
    canonicalJson(report.processActivation) !== canonicalJson(receipt.processActivation)
  ) {
    return 'verification activation differs from lifecycle activation';
  }
  return null;
}
