import { CanonicalJsonError } from 'stitchkit/primitives';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  CanonicalJsonLimitError,
  type CanonicalJsonRefusal,
  canonicalJson,
} from '../../../src/canonical-serialization.ts';

function canonicalJsonErrorOf(
  error: unknown,
): { reason: CanonicalJsonRefusal; message: string } | null {
  if (error instanceof CanonicalJsonLimitError || error instanceof CanonicalJsonError) {
    return { reason: error.reason, message: error.message };
  }
  return null;
}

/**
 * Contextual refusal for canonical JSON limit failures during release stages.
 *
 * A bare `CanonicalJsonError` prints only "Value has more nodes than maxNodes"
 * with neither a refusal code nor the value or stage that tripped the limit.
 */
export class ReleaseCanonicalJsonRefusal extends Error {
  readonly code = 'release-canonical-json-limit';
  readonly reason: CanonicalJsonError['reason'];
  readonly subject: string;
  readonly stage: string | null;
  readonly detail: string;

  constructor(input: {
    reason: CanonicalJsonError['reason'];
    detail: string;
    subject: string;
    stage: string | null;
    cause?: unknown;
  }) {
    const where = input.stage ? ` in stage ${input.stage}` : '';
    super(
      `release-canonical-json-limit: failed to serialize ${input.subject}${where} (${input.reason}: ${input.detail})`,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = 'ReleaseCanonicalJsonRefusal';
    this.reason = input.reason;
    this.subject = input.subject;
    this.stage = input.stage;
    this.detail = input.detail;
  }
}

export function canonicalJsonForRelease(
  value: unknown,
  context: { subject: string; stage?: string | null },
): string {
  try {
    return canonicalJson(value);
  } catch (error) {
    const canonical = canonicalJsonErrorOf(error);
    if (canonical !== null) {
      throw new ReleaseCanonicalJsonRefusal({
        reason: canonical.reason,
        detail: canonical.message,
        subject: context.subject,
        stage: context.stage ?? null,
        cause: error,
      });
    }
    throw error;
  }
}

export function canonicalDigestForRelease(
  value: unknown,
  context: { subject: string; stage?: string | null },
): string {
  try {
    return canonicalDigest(value);
  } catch (error) {
    const canonical = canonicalJsonErrorOf(error);
    if (canonical !== null) {
      throw new ReleaseCanonicalJsonRefusal({
        reason: canonical.reason,
        detail: canonical.message,
        subject: context.subject,
        stage: context.stage ?? null,
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Attach stage context to any `CanonicalJsonError` (or unstaged
 * `ReleaseCanonicalJsonRefusal`) escaping a release stage.
 */
export function wrapReleaseCanonicalJsonError(
  error: unknown,
  context: { stage: string; subject?: string },
): unknown {
  if (error instanceof ReleaseCanonicalJsonRefusal) {
    if (error.stage !== null) return error;
    return new ReleaseCanonicalJsonRefusal({
      reason: error.reason,
      detail: error.detail,
      subject: error.subject,
      stage: context.stage,
      cause: error,
    });
  }
  const canonical = canonicalJsonErrorOf(error);
  if (canonical !== null) {
    return new ReleaseCanonicalJsonRefusal({
      reason: canonical.reason,
      detail: canonical.message,
      subject: context.subject ?? 'release payload',
      stage: context.stage,
      cause: error,
    });
  }
  return error;
}
