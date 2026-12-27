import { readFile } from 'node:fs/promises';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { ServingCompositionRefusal } from '../plan/serving-composition-refusal.ts';
import {
  type ReleaseMetadata,
  type ReleaseVerification,
  ReleaseVerificationSchema,
} from './evidence-schema.ts';

/** A verification proves one completed activation, including its event identity. */
function previousVerificationMismatch(input: {
  sha: string;
  planDigest: string;
  metadata: ReleaseMetadata;
  report: ReleaseVerification;
}): string | null {
  const { sha, planDigest, metadata, report } = input;
  const activation = metadata.processActivation;
  if (metadata.sha !== sha || report.sha !== sha) return 'release SHA differs';
  if (metadata.processActivationIntent !== null) return 'activation intent is unfinished';
  if (!metadata.activatedAt || !activation) return 'activation is not recorded';
  if (activation.progress?.activationCompleted === false)
    return 'activation is incomplete';
  if (activation.planDigest !== planDigest) return 'activation plan digest differs';
  if (canonicalDigest(report.processActivation) !== canonicalDigest(activation))
    return 'verification belongs to another activation';
  if (canonicalDigest(report.processBindings) !== canonicalDigest(activation.bindings))
    return 'verified process bindings differ';
  if (report.plan && canonicalDigest(report.plan) !== planDigest)
    return 'verification plan digest differs';
  if (
    Date.parse(report.verifiedAt) < Date.parse(metadata.activatedAt) ||
    Date.parse(report.verifiedAt) < Date.parse(activation.activatedAt)
  )
    return 'verification predates activation';
  return null;
}

export async function readPreviousVerification(input: {
  sha: string;
  planDigest: string;
  metadata: ReleaseMetadata;
  verificationReportPath: string;
}): Promise<{ verified: boolean; reason: string | null }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(input.verificationReportPath, 'utf8'));
  } catch (cause) {
    if (isMissing(cause))
      return { verified: false, reason: 'verification report is missing' };
    throw new ServingCompositionRefusal(
      'serving-verification-invalid',
      'cannot read the declared verification report',
      { cause },
    );
  }
  const parsed = ReleaseVerificationSchema.safeParse(raw);
  if (!parsed.success)
    throw new ServingCompositionRefusal(
      'serving-verification-invalid',
      'the declared verification report is invalid',
      { cause: parsed.error },
    );
  const reason = previousVerificationMismatch({ ...input, report: parsed.data });
  return { verified: reason === null, reason };
}

/** A retained source cannot resume an intent other than the one it was sealed for. */
export function assertPreparedPlanDigest(
  metadata: Pick<ReleaseMetadata, 'preparedPlanDigest' | 'processActivation'>,
  planDigest: string,
): void {
  if (
    (metadata.preparedPlanDigest ?? metadata.processActivation?.planDigest) !== planDigest
  )
    throw new ServingCompositionRefusal(
      'candidate-composition-mismatch',
      'a sealed source cannot resume a different plan; name a new release',
    );
}
