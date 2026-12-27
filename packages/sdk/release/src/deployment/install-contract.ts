import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { ArtifactIdentitySchema } from '../artifact/artifact-identity-contract.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import { ComponentReleasePlanSchema } from '../plan/component-plan-contract.ts';
import { ProductPublicationSchema } from '../product/product-release-contract.ts';
import { ProductVersionSchema } from '../product/product-version.ts';
import { ReleaseUnitKeySchema } from '../release/unit-contract.ts';
import { DeploymentPortRequestsSchema } from './port-adoption.ts';

export const DeploymentInstallSelectionSchema = z.strictObject({
  deployment: ReleaseObservationIdentitySchema,
  nodeId: ReleaseNodeIdSchema,
  artifactStore: AbsolutePathSchema,
  buildDataRoot: AbsolutePathSchema.optional(),
  version: ProductVersionSchema.optional(),
});
export type DeploymentInstallSelection = z.infer<typeof DeploymentInstallSelectionSchema>;

const InstalledReleaseSchema = z.strictObject({
  version: ProductVersionSchema,
  sha: GitShaSchema,
  artifactDigest: Sha256HexSchema,
  contentDigest: Sha256HexSchema,
  invocationId: ReleaseInvocationIdSchema,
  catalogRevision: z.number().int().nonnegative(),
});
export type InstalledRelease = z.infer<typeof InstalledReleaseSchema>;

const PlanBodySchema = z.strictObject({
  schema: z.literal('deployment-install-plan/v1'),
  deployment: ReleaseObservationIdentitySchema,
  target: z.strictObject({
    nodeId: ReleaseNodeIdSchema,
    runtimeRoot: AbsolutePathSchema,
    bindingDigest: Sha256HexSchema,
  }),
  release: z.strictObject({
    requestedVersion: ProductVersionSchema.nullable(),
    version: ProductVersionSchema,
    tag: z.string().min(1),
    sha: GitShaSchema,
    publicationDigest: Sha256HexSchema,
  }),
  artifact: z.strictObject({
    target: ReleaseUnitKeySchema,
    identity: ArtifactIdentitySchema,
    contentDigest: Sha256HexSchema,
    gateReceiptDigest: Sha256HexSchema,
  }),
  actions: z.strictObject({
    kind: z.literal('adopt-and-activate'),
    ports: DeploymentPortRequestsSchema,
    releasePlan: ComponentReleasePlanSchema,
  }),
});

const DeploymentInstallPlanSchema = PlanBodySchema.extend({
  digest: Sha256HexSchema,
}).refine(({ digest, ...plan }) => canonicalDigest(plan) === digest, {
  path: ['digest'],
  error: 'deployment installation plan digest mismatch',
});
export type DeploymentInstallPlan = z.infer<typeof DeploymentInstallPlanSchema>;

const DeploymentInstallEnvironmentProvisionSchema = z.strictObject({
  targetPath: AbsolutePathSchema,
  contentSha256: Sha256HexSchema,
});

export const DeploymentInstallApprovalSchema = z.strictObject({
  plan: DeploymentInstallPlanSchema,
  publication: ProductPublicationSchema,
  projectDigest: Sha256HexSchema,
  nodeDigest: Sha256HexSchema,
  environmentProvision: DeploymentInstallEnvironmentProvisionSchema.optional(),
});

export function sealDeploymentInstallPlan(
  input: z.input<typeof PlanBodySchema>,
): DeploymentInstallPlan {
  const plan = PlanBodySchema.parse(input);
  return { ...plan, digest: canonicalDigest(plan) };
}

const ResultFields = { schema: z.literal('deployment-install-result/v1') };
export const DeploymentInstallResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...ResultFields,
    status: z.literal('planned'),
    plan: DeploymentInstallPlanSchema,
    installed: InstalledReleaseSchema.nullable(),
  }),
  z.strictObject({
    ...ResultFields,
    status: z.enum(['installed', 'already-installed']),
    plan: DeploymentInstallPlanSchema,
    installed: InstalledReleaseSchema,
  }),
  z.strictObject({
    ...ResultFields,
    status: z.literal('refused'),
    code: z.enum([
      'invalid-request',
      'plan-unavailable',
      'plan-changed',
      'installation-failed',
    ]),
    confirmedDigest: Sha256HexSchema.nullable(),
    currentDigest: Sha256HexSchema.nullable(),
  }),
]);
export type DeploymentInstallResult = z.infer<typeof DeploymentInstallResultSchema>;

export class DeploymentInstallPlanChanged extends Error {
  constructor(
    readonly currentDigest: string | null,
    cause?: unknown,
  ) {
    super('deployment-install-plan-changed', { cause });
  }
}
