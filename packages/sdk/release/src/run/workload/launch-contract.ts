import { z } from 'zod';
import { ManagedInstallSchema } from '../../build/managed-install-contract.ts';
import { RunBudgetSchema } from '../envelope-contract.ts';
import { RunWorkloadFailureSchema } from './contract.ts';

const AbsolutePathSchema = z.string().startsWith('/').min(2);

/** Local process protocol; payload bytes use stdio and never enter these documents. */
export const WorkloadLaunchRequestSchema = z.strictObject({
  schema: z.literal('node-workload-request/v1'),
  label: z.string().min(1).max(256),
  mode: z.enum(['disposable', 'resident']),
  budget: RunBudgetSchema.optional(),
  io: z.enum(['finite', 'streaming', 'pty']).optional(),
  profileFile: AbsolutePathSchema.optional(),
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: AbsolutePathSchema,
  scratchRoot: AbsolutePathSchema,
  install: ManagedInstallSchema.optional(),
  cacheAccess: z.enum(['writer', 'maintenance']).optional(),
  env: z.record(z.string(), z.string()).optional(),
  envPolicy: z.enum(['ambient', 'declared-only']).optional(),
  timeoutMs: z.number().int().positive().max(86_400_000),
  maxOutputBytes: z.number().int().positive().max(1_073_741_824),
  maxStdinBytes: z.number().int().positive().max(1_073_741_824),
  killGraceMs: z.number().int().nonnegative().max(10_000).optional(),
  cleanupTimeoutMs: z.number().int().positive().max(30_000).optional(),
  /**
   * How long the request stands in the node's line for its place, beside `timeoutMs` rather than
   * inside it: absent or 0 is a refusal at once, because a caller of this protocol bounds the whole
   * call and a wait it did not name would spend the payload's time.
   */
  waitSeconds: z.number().int().nonnegative().max(7_200).optional(),
});
export type WorkloadLaunchRequest = z.infer<typeof WorkloadLaunchRequestSchema>;

export const WorkloadLaunchResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('node-workload-result/v1'),
    status: z.literal('completed'),
    admissionId: z.uuid(),
    budget: RunBudgetSchema.optional(),
    exitCode: z.number().int().min(0).max(255).nullable(),
    signal: z.string().nullable(),
    reason: z.string().nullable(),
    failures: z.array(RunWorkloadFailureSchema).optional(),
  }),
  z.strictObject({
    schema: z.literal('node-workload-result/v1'),
    status: z.literal('refused'),
    reason: z.string().min(1),
    detail: z.string(),
  }),
  z.strictObject({
    schema: z.literal('node-workload-result/v1'),
    status: z.literal('failed'),
    reason: z.string().min(1),
    detail: z.string(),
  }),
]);
export type WorkloadLaunchResult = z.infer<typeof WorkloadLaunchResultSchema>;
