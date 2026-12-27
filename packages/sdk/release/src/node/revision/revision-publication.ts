import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../../contract/observation.ts';
import { KebabIdentifierSchema } from '../../contract/primitives.ts';
import { ReleaseLifecycleReceiptSchema } from '../../engine/outcome-schema.ts';
import { ComponentReleasePlanSchema } from '../../plan/component-plan-contract.ts';
import {
  type VerifiedReleaseReceiptReader,
  VerifiedReleaseReceiptReadInputSchema,
  VerifiedReleaseReceiptReadResultSchema,
} from '../../release/verified-release-receipt-contract.ts';
import {
  RevisionPublicationPolicySchema,
  RevisionSourceSchema,
} from './revision-contract.ts';

export const REVISION_PUBLICATION_LIFECYCLE: [
  'source-resolved',
  'planned',
  'gated',
  'candidate-sealed',
  'activated',
  'verified',
  'terminal',
] = [
  'source-resolved',
  'planned',
  'gated',
  'candidate-sealed',
  'activated',
  'verified',
  'terminal',
];

export const RevisionPublicationPlanSchema = z.strictObject({
  schema: z.literal('revision-publication-plan/v1'),
  source: RevisionSourceSchema,
  policy: RevisionPublicationPolicySchema,
  reason: z.string().min(8).max(512),
  releasePlan: ComponentReleasePlanSchema,
  releasePlanDigest: Sha256HexSchema,
  plannedGates: z.array(KebabIdentifierSchema),
  executedGates: z.array(KebabIdentifierSchema),
  omittedGates: z.array(KebabIdentifierSchema),
  mandatoryRuntimeVerification: z.literal(true),
  lifecycle: z.tuple([
    z.literal('source-resolved'),
    z.literal('planned'),
    z.literal('gated'),
    z.literal('candidate-sealed'),
    z.literal('activated'),
    z.literal('verified'),
    z.literal('terminal'),
  ]),
});
export type RevisionPublicationPlan = z.infer<typeof RevisionPublicationPlanSchema>;

export function releasePlanForPublication(
  raw: z.input<typeof RevisionPublicationPlanSchema>,
): z.infer<typeof ComponentReleasePlanSchema> {
  const publication = RevisionPublicationPlanSchema.parse(raw);
  return ComponentReleasePlanSchema.parse({
    ...publication.releasePlan,
    gates: publication.executedGates,
    deferrableGates: publication.releasePlan.deferrableGates.filter((gate) =>
      publication.executedGates.includes(gate),
    ),
  });
}

/**
 * Policy is applied only after the canonical component plan exists. Callers cannot
 * invent change scopes or planned gates at this boundary.
 */
export function planRevisionPublication(input: {
  source: z.input<typeof RevisionSourceSchema>;
  policy: z.input<typeof RevisionPublicationPolicySchema>;
  reason: string;
  /** Canonical plan resolved inside the trusted owner executor boundary. */
  releasePlan: z.input<typeof ComponentReleasePlanSchema>;
}): RevisionPublicationPlan {
  const source = RevisionSourceSchema.parse(input.source);
  const policy = RevisionPublicationPolicySchema.parse(input.policy);
  const releasePlan = ComponentReleasePlanSchema.parse(input.releasePlan);
  const plannedGates = [...releasePlan.gates];
  const mayDefer =
    policy === 'expedited' &&
    !releasePlan.databaseImpact &&
    releasePlan.controlPlanePaths.length === 0;
  const deferrable = new Set(mayDefer ? releasePlan.deferrableGates : []);
  const executedGates = plannedGates.filter((gate) => !deferrable.has(gate));
  const omittedGates = plannedGates.filter((gate) => deferrable.has(gate));
  return RevisionPublicationPlanSchema.parse({
    schema: 'revision-publication-plan/v1',
    source,
    policy,
    reason: input.reason,
    releasePlan,
    releasePlanDigest: canonicalDigest(releasePlan),
    plannedGates,
    executedGates,
    omittedGates,
    mandatoryRuntimeVerification: true,
    lifecycle: REVISION_PUBLICATION_LIFECYCLE,
  });
}

export const VerifiedRevisionServingEvidenceSchema = z.strictObject({
  schema: z.literal('verified-revision-serving-evidence/v1'),
  invocationId: ReleaseInvocationIdSchema,
  identity: ReleaseObservationIdentitySchema,
  profileKind: z.enum(['development', 'production', 'preview']),
  profileRevision: z.number().int().nonnegative(),
  source: RevisionSourceSchema,
  receiptDigest: Sha256HexSchema,
  servingDigest: Sha256HexSchema,
  verifiedAt: UtcInstantSchema,
});
export type VerifiedRevisionServingEvidence = z.infer<
  typeof VerifiedRevisionServingEvidenceSchema
>;

function projectVerifiedRevisionServingEvidence(
  raw: z.input<typeof VerifiedReleaseReceiptReadResultSchema>,
): VerifiedRevisionServingEvidence {
  const input = VerifiedReleaseReceiptReadResultSchema.parse(raw);
  if (input.status !== 'ok') {
    throw new Error(`Verified publication receipt is ${input.status}`);
  }
  const receipt = ReleaseLifecycleReceiptSchema.parse(JSON.parse(input.bytes));
  if (!receipt.publication) {
    throw new Error('Verified receipt has no revision publication context');
  }
  if (!receipt.observation || !receipt.invocationId || !receipt.servingDigest) {
    throw new Error('Verified receipt has incomplete serving identity evidence');
  }
  if (receipt.publication.source.sha !== receipt.sha) {
    throw new Error('Verified receipt source differs from its released revision');
  }
  if (receipt.publication.executionPlanDigest !== canonicalDigest(receipt.plan)) {
    throw new Error('Verified receipt execution plan digest mismatch');
  }
  const expectedExecuted = receipt.publication.plannedGates.filter(
    (gate) => !receipt.publication?.omittedGates.includes(gate),
  );
  const recordedGates =
    receipt.gateEvidence.mode === 'split-executed'
      ? [
          ...receipt.gateEvidence.sourceGates,
          ...receipt.gateEvidence.targetGates,
          ...receipt.gateEvidence.databaseGates,
        ]
      : receipt.gateEvidence.gates;
  if (
    canonicalJson(expectedExecuted) !== canonicalJson(receipt.plan.gates) ||
    canonicalJson(recordedGates) !== canonicalJson(receipt.plan.gates)
  ) {
    throw new Error('Verified receipt gate evidence differs from publication policy');
  }
  return VerifiedRevisionServingEvidenceSchema.parse({
    schema: 'verified-revision-serving-evidence/v1',
    invocationId: receipt.invocationId,
    identity: receipt.observation,
    profileKind: receipt.publication.profileKind,
    profileRevision: receipt.publication.profileRevision,
    source: receipt.publication.source,
    receiptDigest: input.sha256,
    servingDigest: receipt.servingDigest,
    verifiedAt: receipt.verifiedAt,
  });
}

export function revisionServingDigest(input: {
  outputTrees: Record<string, string>;
  processBindings: Record<
    string,
    { sha: string; releaseRoot: string; outputs: Record<string, string> }
  >;
}): string {
  const serving = z
    .object({
      outputTrees: z.record(z.string(), Sha256HexSchema),
      processBindings: z.record(
        z.string(),
        z.object({
          sha: GitShaSchema,
          releaseRoot: z.string().min(1),
          outputs: z.record(z.string(), Sha256HexSchema),
        }),
      ),
    })
    .parse(input);
  return canonicalDigest({
    outputTrees: Object.fromEntries(Object.entries(serving.outputTrees).toSorted()),
    processBindings: Object.fromEntries(
      Object.entries(serving.processBindings)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, binding]) => [
          name,
          {
            outputs: Object.fromEntries(Object.entries(binding.outputs).toSorted()),
          },
        ]),
    ),
  });
}

export const RevisionReconciliationSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('revision-reconciliation/v1'),
    status: z.literal('pending'),
    workspaceSha: GitShaSchema,
  }),
  z.strictObject({
    schema: z.literal('revision-reconciliation/v1'),
    status: z.literal('divergent'),
    workspaceSha: GitShaSchema,
    committedSha: GitShaSchema,
    workspaceServingDigest: Sha256HexSchema,
    committedServingDigest: Sha256HexSchema,
  }),
  z.strictObject({
    schema: z.literal('revision-reconciliation/v1'),
    status: z.literal('reconciled'),
    workspaceSha: GitShaSchema,
    committedSha: GitShaSchema,
    servingDigest: Sha256HexSchema,
  }),
]);

export async function reconcileRevisionPublication(input: {
  /** Trusted fixed-root reader; callers provide no receipt path or bytes. */
  reader: VerifiedReleaseReceiptReader;
  workspace: z.input<typeof VerifiedReleaseReceiptReadInputSchema>;
  committed?: z.input<typeof VerifiedReleaseReceiptReadInputSchema>;
}): Promise<z.infer<typeof RevisionReconciliationSchema>> {
  const workspaceReference = VerifiedReleaseReceiptReadInputSchema.parse(input.workspace);
  const workspace = projectVerifiedRevisionServingEvidence(
    await input.reader(workspaceReference),
  );
  if (workspace.source.kind !== 'workspace-snapshot') {
    throw new Error('Workspace reconciliation evidence must name a workspace snapshot');
  }
  if (!input.committed) {
    return RevisionReconciliationSchema.parse({
      schema: 'revision-reconciliation/v1',
      status: 'pending',
      workspaceSha: workspace.source.sha,
    });
  }
  const committedReference = VerifiedReleaseReceiptReadInputSchema.parse(input.committed);
  const committed = projectVerifiedRevisionServingEvidence(
    await input.reader(committedReference),
  );
  if (committed.source.kind !== 'committed') {
    throw new Error('Committed reconciliation evidence must name a committed revision');
  }
  if (
    canonicalJson(workspace.identity) !== canonicalJson(committed.identity) ||
    workspace.profileKind !== committed.profileKind ||
    workspace.profileRevision !== committed.profileRevision
  ) {
    throw new Error(
      'Reconciliation evidence belongs to a different deployment or profile',
    );
  }
  if (workspace.servingDigest !== committed.servingDigest) {
    return RevisionReconciliationSchema.parse({
      schema: 'revision-reconciliation/v1',
      status: 'divergent',
      workspaceSha: workspace.source.sha,
      committedSha: committed.source.sha,
      workspaceServingDigest: workspace.servingDigest,
      committedServingDigest: committed.servingDigest,
    });
  }
  return RevisionReconciliationSchema.parse({
    schema: 'revision-reconciliation/v1',
    status: 'reconciled',
    workspaceSha: workspace.source.sha,
    committedSha: committed.source.sha,
    servingDigest: committed.servingDigest,
  });
}
