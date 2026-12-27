import path from 'node:path';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';

export const NodeUpdateAbsolutePathSchema = z
  .string()
  .refine(
    (value) =>
      path.isAbsolute(value) &&
      !['\0', '\r', '\n'].some((delimiter) => value.includes(delimiter)),
    'path must be absolute and contain no control delimiters',
  );
/**
 * Below the publisher's 300 s Wire call and above a slow link: the 0.252.0 suite reached a roaming
 * node in about 120 s, so the former 120 s refused six updates in a row.
 */
export const NODE_UPDATE_TRANSFER_TIMEOUT_MS = 240_000;
/** The longest transfer a declared source may ask for. */
export const NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS = 900_000;
const TransferBudgetSchema = {
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(NODE_UPDATE_TRANSFER_TIMEOUT_MAX_MS)
    .optional(),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(4 * 1024 ** 3)
    .optional(),
};

/** Delivery chooses bytes; the existing Dist binding alone chooses their authority. */
export const NodeUpdateSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('local'),
    root: NodeUpdateAbsolutePathSchema,
    ...TransferBudgetSchema,
  }),
  z.strictObject({
    kind: z.literal('ssh'),
    host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    root: NodeUpdateAbsolutePathSchema,
    ...TransferBudgetSchema,
  }),
  /* The signed store as static files the node pulls: HTTPS, or HTTP to a loopback mirror. */
  z.strictObject({
    kind: z.literal('http'),
    url: z.url({ protocol: /^https?$/ }).max(2048),
    ...TransferBudgetSchema,
  }),
  /* Signed public GitHub Releases verified against an Ed25519 SHA256SUMS.sig key or signed key ring. */
  z
    .strictObject({
      kind: z.literal('github-releases'),
      repository: z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
      publicKeyFile: NodeUpdateAbsolutePathSchema.optional(),
      rootPublicKeyFile: NodeUpdateAbsolutePathSchema.optional(),
      apiBaseUrl: z
        .url({ protocol: /^https?$/ })
        .max(2048)
        .optional(),
      ...TransferBudgetSchema,
    })
    .superRefine((value, context) => {
      if (value.publicKeyFile !== undefined && value.rootPublicKeyFile !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['rootPublicKeyFile'],
          message: 'publicKeyFile and rootPublicKeyFile are mutually exclusive',
        });
      }
    }),
]);
export type NodeUpdateSource = z.infer<typeof NodeUpdateSourceSchema>;

/** Where a node takes its releases from, in one line. */
export function describeNodeUpdateSource(source: NodeUpdateSource): string {
  switch (source.kind) {
    case 'http':
      return source.url;
    case 'ssh':
      return `${source.host}:${source.root}`;
    case 'local':
      return source.root;
    case 'github-releases':
      return `github-releases:${source.repository}`;
  }
}

export const NodeUpdateRequestSchema = z.strictObject({
  mode: z.enum(['apply', 'check']),
  runtime: NodeUpdateAbsolutePathSchema.optional(),
});
export type NodeUpdateRequest = z.infer<typeof NodeUpdateRequestSchema>;

const NodeUpdateStageSchema = z.enum([
  'preflight',
  'delivery',
  'verification',
  'replication',
  'materialize',
  'compile',
  'install',
  'self-verification',
]);
export type NodeUpdateStage = z.infer<typeof NodeUpdateStageSchema>;

export const NodeUpdateEventSchema = z.strictObject({
  schema: z.literal('node-update-event/v1'),
  operationId: z.uuid(),
  stage: NodeUpdateStageSchema,
  state: z.enum(['started', 'completed']),
  elapsedMs: z.number().nonnegative(),
  bytes: z.number().int().nonnegative().optional(),
});
export type NodeUpdateEvent = z.infer<typeof NodeUpdateEventSchema>;

export const NodeUpdateAuthoritySchema = z.strictObject({
  version: ReleaseVersionSchema,
  revision: z.number().int().positive(),
  releaseDigest: Sha256HexSchema,
});
export type NodeUpdateAuthority = z.infer<typeof NodeUpdateAuthoritySchema>;

export const NodeUpdateProofSchema = z.strictObject({
  version: ReleaseVersionSchema,
  planeVersion: ReleaseVersionSchema,
  resident: z.enum(['ready', 'not-declared']),
  available: NodeUpdateAuthoritySchema.nullable().optional(),
  inventory: z.strictObject({
    outcome: z.enum(['ok', 'degraded']),
    errors: z.number().int().nonnegative(),
  }),
});
export type NodeUpdateProof = z.infer<typeof NodeUpdateProofSchema>;

const NodeUpdateBusyHolderSchema = z.strictObject({
  pid: z.number().int().positive(),
  acquiredAt: UtcInstantSchema,
});
export type NodeUpdateBusyHolder = z.infer<typeof NodeUpdateBusyHolderSchema>;

export const NodeUpdateResultSchema = z.strictObject({
  schema: z.literal('node-update/v1'),
  operationId: z.uuid(),
  status: z.enum([
    'updated',
    'current',
    'available',
    'held',
    'incomplete-source',
    'unbound',
    'origin-behind',
    'unavailable',
    'failed',
    'cancelled',
    'busy',
  ]),
  mode: z.enum(['apply', 'check']),
  fromVersion: z.string().nullable(),
  target: NodeUpdateAuthoritySchema.nullable(),
  available: NodeUpdateAuthoritySchema.nullable(),
  observedVersion: z.string().nullable(),
  selfVerification: z.enum(['verified', 'not-run', 'failed']),
  proof: NodeUpdateProofSchema.nullable(),
  detail: z.string().min(1),
  stage: NodeUpdateStageSchema,
  checkedAt: UtcInstantSchema,
  elapsedMs: z.number().nonnegative(),
  transferredBytes: z.number().int().nonnegative(),
  /** Present on `busy` only when the held lock file carries a valid kernel-flock trace. */
  busyHolder: NodeUpdateBusyHolderSchema.optional(),
});
export type NodeUpdateResult = z.infer<typeof NodeUpdateResultSchema>;

export function nodeUpdateExitCode(result: Pick<NodeUpdateResult, 'status'>): number {
  if (result.status === 'held') return 3;
  if (result.status === 'cancelled') return 130;
  if (result.status === 'busy') return 4;
  return ['updated', 'current', 'available'].includes(result.status) ? 0 : 1;
}
