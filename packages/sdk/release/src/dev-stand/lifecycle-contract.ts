import { z } from 'zod';
import { validateRecoverablePath } from '../node/dev-stands/recoverable-path-validation.ts';

/** Wake command and readiness configuration declared by a DEV stand project. */
export const DevStandWakeDeclarationSchema = z.strictObject({
  lockfile: z.string().min(1).max(256).default('bun.lock'),
  install: z
    .array(z.string().min(1))
    .min(1)
    .max(32)
    .default(['bun', 'install', '--frozen-lockfile']),
  build: z.array(z.string().min(1)).min(1).max(32).optional(),
  requiredDiskBytes: z
    .number()
    .int()
    .nonnegative()
    .default(512 * 1024 * 1024),
  requiredMemoryBytes: z
    .number()
    .int()
    .nonnegative()
    .default(256 * 1024 * 1024),
  commandTimeoutMs: z.number().int().min(1_000).max(1_800_000).default(300_000),
  readinessUrls: z.array(z.url()).max(16).default([]),
  externalUrls: z.array(z.url()).max(16).default([]),
  probeTimeoutMs: z.number().int().min(200).max(120_000).default(15_000),
  probeIntervalMs: z.number().int().min(50).max(5_000).default(150),
});
export type DevStandWakeDeclaration = z.infer<typeof DevStandWakeDeclarationSchema>;

/** Activity tracking configuration declared by a DEV stand project. */
export const DevStandActivityDeclarationSchema = z.strictObject({
  idleAfterSeconds: z
    .number()
    .int()
    .min(1)
    .max(30 * 86_400)
    .optional(),
  ignoredPaths: z.array(z.string().min(1).max(256)).max(64).default([]),
});
export type DevStandActivityDeclaration = z.infer<
  typeof DevStandActivityDeclarationSchema
>;

/** Validated array of relative recoverable directory/build-info paths for parking a DEV stand. */
export const DevStandRecoverablePathsSchema = z
  .array(z.string().min(1).max(256))
  .max(64)
  .superRefine((paths, ctx) => {
    for (const [index, entry] of paths.entries()) {
      try {
        validateRecoverablePath(entry);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: [index],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });

/** Optional project-declared stand lifecycle overrides serialized into owned unit metadata. */
export const DevStandLifecycleSchema = z.strictObject({
  permanent: z.boolean().optional(),
  recoverablePaths: DevStandRecoverablePathsSchema.optional(),
  wake: DevStandWakeDeclarationSchema.optional(),
  activity: DevStandActivityDeclarationSchema.optional(),
});
export type DevStandLifecycle = z.infer<typeof DevStandLifecycleSchema>;

/** Shape mixed into `defineDevStand` and `defineApp({ dev })` for stand parking/waking metadata. */
export const DevStandLifecycleShape = {
  permanent: z.boolean().optional(),
  recoverablePaths: DevStandRecoverablePathsSchema.optional(),
  wake: DevStandWakeDeclarationSchema.optional(),
  activity: DevStandActivityDeclarationSchema.optional(),
};

/** Extract declared lifecycle fields, returning `undefined` when all are omitted so unit digests stay unchanged. */
export function extractDevStandLifecycle(
  source: DevStandLifecycle | undefined,
): DevStandLifecycle | undefined {
  if (source === undefined) return undefined;
  const out: DevStandLifecycle = {
    ...(source.permanent !== undefined ? { permanent: source.permanent } : {}),
    ...(source.recoverablePaths !== undefined
      ? { recoverablePaths: [...source.recoverablePaths] }
      : {}),
    ...(source.wake !== undefined ? { wake: source.wake } : {}),
    ...(source.activity !== undefined ? { activity: source.activity } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}
