import { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { PortVariableKeySchema } from '../contract/port-variable.ts';
import { PortSchema } from '../contract/primitives.ts';

export const DeploymentReservationRecoveryRequestSchema = z.strictObject({
  requestId: z.uuid(),
  sha: GitShaSchema,
  expectedRevision: z.number().int().nonnegative(),
  expectedDigest: Sha256HexSchema,
});
export type DeploymentReservationRecoveryRequest = z.infer<
  typeof DeploymentReservationRecoveryRequestSchema
>;

export const DeploymentReservationRecoveryReceiptSchema = z
  .strictObject({
    schema: z.literal('deployment-reservation-recovery/v1'),
    request: DeploymentReservationRecoveryRequestSchema,
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: z.string().startsWith('/'),
    repositoryId: z.string().min(1),
    declarationDigest: Sha256HexSchema,
    source: z.strictObject({
      revision: z.number().int().nonnegative(),
      digest: Sha256HexSchema,
    }),
    targetRevision: z.number().int().positive(),
    changes: z
      .array(
        z.strictObject({
          variable: PortVariableKeySchema,
          from: PortSchema,
          to: PortSchema,
        }),
      )
      .min(1),
    committedAt: UtcInstantSchema,
    digest: Sha256HexSchema,
  })
  .superRefine((receipt, context) => {
    const { digest, ...body } = receipt;
    if (digest !== canonicalDigest(body))
      context.addIssue({
        code: 'custom',
        path: ['digest'],
        message: 'reservation recovery receipt digest differs',
      });
    if (
      receipt.source.revision !== receipt.request.expectedRevision ||
      receipt.source.digest !== receipt.request.expectedDigest ||
      receipt.targetRevision !== receipt.source.revision + 1
    )
      context.addIssue({
        code: 'custom',
        path: ['source'],
        message: 'reservation recovery revision fence differs',
      });
    if (
      new Set(receipt.changes.map((change) => change.variable)).size !==
        receipt.changes.length ||
      new Set(receipt.changes.map((change) => change.from)).size !==
        receipt.changes.length ||
      new Set(receipt.changes.map((change) => change.to)).size !==
        receipt.changes.length ||
      receipt.changes.some((change) => change.from === change.to)
    )
      context.addIssue({
        code: 'custom',
        path: ['changes'],
        message: 'reservation recovery changes must be distinct corrections',
      });
  });
export type DeploymentReservationRecoveryReceipt = z.infer<
  typeof DeploymentReservationRecoveryReceiptSchema
>;
export const DeploymentReservationRecoveryResultSchema = z.strictObject({
  deploymentReservationRecovery: DeploymentReservationRecoveryReceiptSchema,
});
