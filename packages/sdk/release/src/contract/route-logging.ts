import { z } from 'zod';
import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { normalizePosixPath } from '../../../src/posix-path.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from './observation.ts';
import { OwnedLogSourceSchema } from './owned-log.ts';
import { KebabIdentifierSchema } from './primitives.ts';

const RouteLogPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      isAbsolutePath(value) &&
      normalizePosixPath(value) === value &&
      !/[\s;{}"'#\\$]/.test(value) &&
      [...value].every((character) => (character.codePointAt(0) ?? 0) >= 0x20),
    'log paths must be canonical absolute paths without nginx punctuation or traversal',
  );

export const DeploymentRouteLoggingPolicySchema = z.strictObject({
  owner: z.literal('node-owned'),
  ordinary: z.strictObject({
    errorLevel: z.enum([
      'debug',
      'info',
      'notice',
      'warn',
      'error',
      'crit',
      'alert',
      'emerg',
    ]),
  }),
  security: z.literal('node-owned'),
  /**
   * The route takes the node's logs where the node owns them, and nginx's own elsewhere. Without
   * it a node that owns no route logs refuses the route.
   */
  optional: z.literal(true).optional(),
});
export type DeploymentRouteLoggingPolicy = z.infer<
  typeof DeploymentRouteLoggingPolicySchema
>;

/**
 * The policy a route is installed with: what it asks for, without the asking. `undefined` when it
 * asks for none, or would do without on a node that owns no route logs.
 */
export function installedRouteLogging(
  policy: DeploymentRouteLoggingPolicy | undefined,
  nodeOwnsRouteLogs: boolean,
): DeploymentRouteLoggingPolicy | undefined {
  if (!policy) return undefined;
  const { optional, ...asked } = policy;
  return optional && !nodeOwnsRouteLogs ? undefined : asked;
}

/** Only an installed node owner chooses source paths and scanner protection. */
export const NodeRouteLoggingOwnershipSchema = z.strictObject({
  schema: z.literal('node-route-logging-owner/v1'),
  nodeId: KebabIdentifierSchema,
  logRoot: RouteLogPathSchema,
  securitySnippetFile: RouteLogPathSchema,
  securitySnippetSha256: Sha256HexSchema,
  securityAccessFile: RouteLogPathSchema,
  accessFormat: z.string().regex(/^[a-zA-Z0-9_]+$/),
  securityFormat: z.string().regex(/^[a-zA-Z0-9_]+$/),
  retentionSeconds: z.number().int().positive().max(31_536_000),
  maxGenerations: z.number().int().min(2).max(128),
  maxBytes: z.number().int().positive().max(17_179_869_184),
  writerUid: z.number().int().nonnegative(),
  writerGid: z.number().int().nonnegative(),
});
export type NodeRouteLoggingOwnership = z.infer<typeof NodeRouteLoggingOwnershipSchema>;

export const DeploymentRouteLogSourceSchema = OwnedLogSourceSchema.safeExtend({
  file: RouteLogPathSchema,
  kind: z.enum(['access', 'error', 'security']),
  semanticRevision: z.literal('nginx-route-logs-v1'),
});
export type DeploymentRouteLogSource = z.infer<typeof DeploymentRouteLogSourceSchema>;

export const DeploymentRouteLogInventorySchema = z.strictObject({
  schema: z.literal('deployment-route-log-inventory/v1'),
  nodeId: KebabIdentifierSchema,
  deployment: ReleaseObservationIdentitySchema,
  routeId: KebabIdentifierSchema,
  configSha256: Sha256HexSchema,
  writerConfigSha256: Sha256HexSchema,
  inventorySha256: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
  status: z.enum(['verified', 'unresolved']),
  reasons: z.array(z.string()),
  contexts: z.array(z.string()),
  sources: z.array(DeploymentRouteLogSourceSchema).length(3),
  historicalBoundary: z.strictObject({
    kind: z.literal('ownership-activation'),
    from: UtcInstantSchema.nullable(),
    earlier: z.literal('gap'),
  }),
});
export type DeploymentRouteLogInventory = z.infer<
  typeof DeploymentRouteLogInventorySchema
>;

export const RouteLogWriterReceiptSchema = z.strictObject({
  schema: z.literal('route-log-writer-receipt/v1'),
  inventorySha256: Sha256HexSchema,
  capturedAt: UtcInstantSchema,
  sources: z.array(
    z.strictObject({
      sourceId: z.string(),
      file: RouteLogPathSchema,
      device: z.string(),
      inode: z.string(),
      bytes: z.number().int().nonnegative(),
      generation: z.number().int().nonnegative(),
      mode: z.number().int(),
      uid: z.number().int().nonnegative(),
      gid: z.number().int().nonnegative(),
      reopenVerified: z.boolean(),
    }),
  ),
  status: z.enum(['verified', 'unresolved']),
  reasons: z.array(z.string()),
});
export type RouteLogWriterReceipt = z.infer<typeof RouteLogWriterReceiptSchema>;
