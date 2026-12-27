import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { RuntimeAttribution } from '../../src/contract/runtime-attribution.ts';
import type { RuntimeCheckReferenceSchema } from '../../src/contract/runtime-check-reference.ts';
import { resolveRuntimeAttribution } from '../../src/runtime/target/attribution.ts';

type RuntimeCheckReference = z.infer<typeof RuntimeCheckReferenceSchema>;

/** Match the full provider identity, including hashed/plain namespace and singleton empty key. */
export function attributeRuntimeCheck(
  reference: RuntimeCheckReference,
  claims: readonly RuntimeAttribution[],
): RuntimeAttribution {
  const key = canonicalDigest(reference);
  return resolveRuntimeAttribution(
    claims.filter((claim) =>
      claim.checks?.some((check) => canonicalDigest(check) === key),
    ),
  );
}
