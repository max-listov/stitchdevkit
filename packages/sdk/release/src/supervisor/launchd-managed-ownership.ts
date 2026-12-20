import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  DevStandBootPolicySchema,
  DevStandDeploymentEnvironmentSchema,
  DevStandProcessTypeSchema,
  LoopbackReadinessUrlSchema,
} from '../dev-stand/platform-schemas.ts';
import {
  DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  MAX_QUICK_RUN_STOP_TIMEOUT_MS,
  MIN_QUICK_RUN_STOP_TIMEOUT_MS,
  QuickRunEnvironmentSchema,
  QuickRunNameSchema,
  QuickRunProcessTypeSchema,
  QuickRunProjectSchema,
  QuickRunRestartPolicySchema,
} from '../quick-run/contract.ts';
import { parseManagedLaunchdPlistOwnership } from './launchd-managed-plist.ts';

/** Canonical ownership metadata embedded in a macOS quick-run LaunchAgent plist comment. */
const LaunchdQuickRunOwnershipSchema = z.strictObject({
  name: QuickRunNameSchema,
  project: QuickRunProjectSchema.optional(),
  environment: QuickRunEnvironmentSchema.optional(),
  boot: DevStandBootPolicySchema.optional(),
  readinessUrl: LoopbackReadinessUrlSchema.optional(),
  cwd: z.string().startsWith('/'),
  executable: z.string().min(1),
  args: z.array(z.string()).max(64),
  env: z.record(z.string().min(1), z.string()),
  envFile: z.string().startsWith('/').nullable(),
  port: z.number().int().min(1).max(65_535).nullable(),
  memoryMb: z.number().int().positive(),
  cpuPercent: z.number().int().positive(),
  restart: QuickRunRestartPolicySchema,
  stopTimeoutMs: z
    .number()
    .int()
    .min(MIN_QUICK_RUN_STOP_TIMEOUT_MS)
    .max(MAX_QUICK_RUN_STOP_TIMEOUT_MS)
    .default(DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS),
  logPath: z.string().startsWith('/'),
  processType: QuickRunProcessTypeSchema.optional(),
  digest: Sha256HexSchema,
});

/** Parsed ownership metadata read from a managed macOS quick-run LaunchAgent plist. */
export type LaunchdQuickRunOwnership = z.infer<typeof LaunchdQuickRunOwnershipSchema>;

/** Canonical ownership metadata embedded in a macOS DEV stand LaunchAgent plist comment. */
const LaunchdDevStandOwnershipSchema = z.strictObject({
  id: z.string().min(1),
  role: z.string().min(1),
  root: z.string().startsWith('/'),
  unit: z.string().min(1),
  kind: z.enum(['service', 'job', 'scheduled']),
  logPath: z.string().startsWith('/'),
  environment: DevStandDeploymentEnvironmentSchema.optional(),
  boot: DevStandBootPolicySchema.optional(),
  processType: DevStandProcessTypeSchema.optional(),
  digest: Sha256HexSchema,
});

/** Parsed ownership metadata read from a managed macOS DEV stand LaunchAgent plist. */
export type LaunchdDevStandOwnership = z.infer<typeof LaunchdDevStandOwnershipSchema>;

/** Parse and verify a `stitchdevkit-quick-run:v1` ownership marker from a LaunchAgent plist. */
export function parseLaunchdQuickRunOwnership(
  bytes: string | Uint8Array,
): LaunchdQuickRunOwnership | null {
  return parseManagedLaunchdPlistOwnership(
    bytes,
    'quick-run',
    LaunchdQuickRunOwnershipSchema,
  );
}

/** Parse and verify a `stitchdevkit-dev-stand:v1` ownership marker from a LaunchAgent plist. */
export function parseLaunchdDevStandOwnership(
  bytes: string | Uint8Array,
): LaunchdDevStandOwnership | null {
  return parseManagedLaunchdPlistOwnership(
    bytes,
    'dev-stand',
    LaunchdDevStandOwnershipSchema,
  );
}
