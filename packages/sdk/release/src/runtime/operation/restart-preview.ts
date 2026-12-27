import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  type RuntimeRestartPreview,
  RuntimeRestartPreviewSchema,
} from '../owner/owner-outcomes.ts';
import type { RuntimePlan } from '../target/plan.ts';

export function createRuntimeRestartPreview(input: {
  catalogRevision: number;
  definitionId: string;
  fromDefinitionRevision: number;
  plan: RuntimePlan;
}): RuntimeRestartPreview {
  const nextDefinitionRevision = input.fromDefinitionRevision + 1;
  const semantic = {
    intent: 'restart',
    catalogRevision: input.catalogRevision,
    definitionId: input.definitionId,
    fromDefinitionRevision: input.fromDefinitionRevision,
    nextDefinitionRevision,
    planDigest: input.plan.digest,
  };
  return RuntimeRestartPreviewSchema.parse({
    schema: 'runtime-restart-preview/v1',
    catalogRevision: input.catalogRevision,
    definitionId: input.definitionId,
    fromDefinitionRevision: input.fromDefinitionRevision,
    nextDefinitionRevision,
    digest: canonicalDigest(semantic),
    plan: input.plan,
  });
}
