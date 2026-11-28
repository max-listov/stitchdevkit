import { z } from 'zod';
import {
  RuntimeAttributionSchema,
  RuntimeProductSchema,
} from '../../contract/runtime-attribution.ts';

const KindSchema = z.enum(['cron', 'timer', 'database', 'fragment']);
const CoordinateSchema = z.strictObject({
  kind: KindSchema,
  scope: z.string().min(1).max(512),
  key: z.string().min(1).max(512),
});
const AbsolutePath = z.string().startsWith('/').max(512);

/** Read scopes and product claims are installation data, never browser input. */
export const RuntimeInventoryPolicySchema = z.strictObject({
  cronFiles: z.array(AbsolutePath).max(64).optional(),
  cronDirectories: z.array(AbsolutePath).max(16).optional(),
  timerUsers: z
    .array(z.string().regex(/^[a-z_][a-z0-9_-]{0,63}$/))
    .max(16)
    .optional(),
  fragmentDirectories: z.array(AbsolutePath).max(16).optional(),
  databaseInstances: z
    .array(
      z.strictObject({
        controller: z.string().min(1).max(128),
        instance: z.string().min(1).max(256),
      }),
    )
    .max(128)
    .optional(),
  declarations: z
    .array(CoordinateSchema.extend({ product: RuntimeProductSchema }))
    .max(512)
    .optional(),
});
export type RuntimeInventoryPolicy = z.infer<typeof RuntimeInventoryPolicySchema>;

const RuntimeInstallationResourceSchema = CoordinateSchema.extend({
  controller: z.string().min(1).max(128),
  management: z.literal('external-managed'),
  state: z.enum(['present', 'unknown']),
  attribution: RuntimeAttributionSchema,
});
export type RuntimeInstallationResource = z.infer<
  typeof RuntimeInstallationResourceSchema
>;

const RuntimeInstallationCoverageSchema = z.strictObject({
  kind: KindSchema,
  scope: z.string().min(1).max(512),
  status: z.enum([
    'observed',
    'declaration-only',
    'unavailable',
    'undeclared',
    'unsupported',
    'truncated',
  ]),
  reason: z.string().max(256).nullable(),
});
export type RuntimeInstallationCoverage = z.infer<
  typeof RuntimeInstallationCoverageSchema
>;

export const RuntimeInstallationInventorySchema = z.strictObject({
  schema: z.literal('runtime-installation-inventory/v1'),
  resources: z.array(RuntimeInstallationResourceSchema).max(2048),
  coverage: z.array(RuntimeInstallationCoverageSchema).max(256),
});
export type RuntimeInstallationInventory = z.infer<
  typeof RuntimeInstallationInventorySchema
>;
