import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from '../../../src/index.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { Pm2ManagerScopeSchema } from '../host-apps/pm2/scope.ts';
import {
  Pm2PredecessorResourcesSchema,
  Pm2ResourceClosureSchema,
} from './pm2-resource-contract.ts';

/** An intentional restart of the retained predecessor, never permission to start a candidate. */
export const Pm2PredecessorMaintenanceRequestSchema = z.strictObject({
  schema: z.literal('pm2-predecessor-maintenance/v2'),
  id: z.uuid(),
  candidateSha: GitShaSchema,
  candidateDigest: Sha256HexSchema,
  runnerSha256: Sha256HexSchema,
  scope: Pm2ManagerScopeSchema.extend({
    daemonPid: z.number().int().positive(),
    daemonInstance: ProcessInstanceSchema,
    executable: AbsolutePathSchema,
    version: z.enum(['7.0.3', '7.0.4', '7.1.2']),
    sourceDigest: Sha256HexSchema,
    logFile: AbsolutePathSchema,
  }).strict(),
  acceptsDisruptiveInterruption: z.literal(true),
  reason: z.string().trim().min(1).max(2048),
  capturedAt: UtcInstantSchema,
  processes: z
    .array(
      z.strictObject({
        name: z.string().min(1),
        pid: z.number().int().positive(),
        pmId: z.number().int().nonnegative(),
        sha: GitShaSchema,
        generationDigest: Sha256HexSchema,
        instanceDigest: Sha256HexSchema,
        instance: ProcessInstanceSchema,
        resources: Pm2PredecessorResourcesSchema,
        requiredTimeoutMs: StopTimeoutMsSchema,
      }),
    )
    .min(1)
    .max(256)
    .refine(
      (rows) => new Set(rows.map((row) => row.name)).size === rows.length,
      'maintenance processes must be unique',
    ),
});
export type Pm2PredecessorMaintenanceRequest = z.infer<
  typeof Pm2PredecessorMaintenanceRequestSchema
>;

export const Pm2PredecessorMaintenanceReceiptSchema = z.strictObject({
  schema: z.literal('pm2-predecessor-maintenance-receipt/v2'),
  request: Pm2PredecessorMaintenanceRequestSchema,
  requestDigest: Sha256HexSchema,
  status: z.enum(['running', 'completed', 'manual-required']),
  updatedAt: UtcInstantSchema,
  failure: z.string().max(2048).optional(),
  processes: z.array(
    z.strictObject({
      name: z.string().min(1),
      status: z.enum(['queued', 'issued', 'restarted']),
      resources: Pm2PredecessorResourcesSchema.optional(),
      released: Pm2ResourceClosureSchema.optional(),
      startedAt: UtcInstantSchema.optional(),
      completedAt: UtcInstantSchema.optional(),
      exit: z.strictObject({ code: z.number().int(), signal: z.string() }).optional(),
      after: z
        .strictObject({
          pid: z.number().int().positive(),
          instanceDigest: Sha256HexSchema,
          instance: ProcessInstanceSchema,
        })
        .optional(),
    }),
  ),
});
export type Pm2PredecessorMaintenanceReceipt = z.infer<
  typeof Pm2PredecessorMaintenanceReceiptSchema
>;
