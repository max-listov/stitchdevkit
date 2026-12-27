import { z } from 'zod';
import { ManagedInstallSchema } from '../../build/managed-install-contract.ts';
import { RunBudgetSchema } from '../envelope-contract.ts';

const PayloadSchema = z.strictObject({
  executable: z.string().min(1),
  args: z.array(z.string()),
  cwd: z.string().startsWith('/'),
  env: z.record(z.string(), z.string()),
  envPolicy: z.enum(['ambient', 'declared-only']),
  timeoutMs: z.number().int().positive().max(86_400_000),
  killGraceMs: z.number().int().nonnegative().max(10_000),
  cleanupTimeoutMs: z.number().int().positive().max(30_000),
  stdin: z.string().optional(),
  maxOutputBytes: z.number().int().positive(),
  maxStdinBytes: z.number().int().positive(),
});

export const RunWorkloadManifestSchema = z.strictObject({
  stateRoot: z.string().startsWith('/'),
  admissionId: z.uuid(),
  unit: z.string().regex(/^devkit-workload-[0-9a-f-]{36}\.scope$/),
  scratchRoot: z.string().startsWith('/'),
  scratchMb: z.number().int().positive(),
  budget: RunBudgetSchema.optional(),
  oomScoreAdjust: z.number().int().min(0).max(1000).optional(),
  install: ManagedInstallSchema.optional(),
  installCacheRoot: z.string().startsWith('/').optional(),
  diskReserveBytes: z.number().int().nonnegative().optional(),
  payload: PayloadSchema,
});
export type RunWorkloadManifest = z.infer<typeof RunWorkloadManifestSchema>;

export const RunWorkloadFailureSchema = z.strictObject({
  source: z.enum(['payload', 'monitor']),
  message: z.string(),
  detail: z.string(),
});
export type RunWorkloadFailure = z.infer<typeof RunWorkloadFailureSchema>;

export const RunWorkloadExitSchema = z.strictObject({
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  reason: z.string().nullable(),
  failures: z.array(RunWorkloadFailureSchema).optional(),
});
export type RunWorkloadExit = z.infer<typeof RunWorkloadExitSchema>;
