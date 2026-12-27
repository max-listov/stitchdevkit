import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { MixedGenerationLifecycleEvidenceSchema } from '../../src/runtime/mixed-generation-conformance.ts';

type MixedGenerationLifecycleEvidence = z.infer<
  typeof MixedGenerationLifecycleEvidenceSchema
>;

/** The lifecycle evidence of a mixed-generation run, with the digest of its content. */
export function createMixedGenerationLifecycleEvidence(input: {
  startedAt: string;
  finishedAt: string;
  steps: MixedGenerationLifecycleEvidence['steps'];
}): MixedGenerationLifecycleEvidence {
  const content = { schema: 'mixed-generation-lifecycle-evidence/v1', ...input };
  return MixedGenerationLifecycleEvidenceSchema.parse({
    ...content,
    digest: canonicalDigest(content),
  });
}
