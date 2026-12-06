import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import {
  HOST_APPS_PRESENTATION_ASSET_READ,
  HostAppPresentationAssetReadInputSchema,
} from '../../host-apps/presentation-contract.ts';
import { NODE_DEV_STANDS_READ } from '../dev-stands/contract.ts';
import { NodeTargetsReadInputSchema } from '../read/identity-lineage-contract.ts';
import {
  HostAppFailureEventCursorSchema,
  NodeReleaseObservationCursorSchema,
} from '../read/read-cursors.ts';
import {
  NodeReleaseLiveLogReadInputSchema,
  NodeReleaseLogReadInputSchema,
  NodeReleaseReceiptReadInputSchema,
} from '../read/read-inputs.ts';

export const MAX_RESIDENT_NODE_READ_REQUEST_BYTES = 4_096;

const RequestBaseSchema = z.object({
  schema: z.literal('resident-node-read-request/v1'),
  requestId: z.uuid(),
});

/** Absent keeps the full response; null starts an opt-in baseline. */
export const KnownRevisionSchema = Sha256HexSchema.nullable().optional();

export const HostAppsSnapshotReadFields = {
  knownRevision: KnownRevisionSchema,
  acceptGzip: z.literal(true).optional(),
};

export const ResidentNodeReadRequestSchema = z.discriminatedUnion('operation', [
  RequestBaseSchema.extend({
    operation: z.literal('catalog-reader-capability'),
    candidateSha256: Sha256HexSchema.optional(),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('host-apps-snapshot'),
    ...HostAppsSnapshotReadFields,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal(HOST_APPS_PRESENTATION_ASSET_READ),
    ...HostAppPresentationAssetReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-targets-read'),
    ...NodeTargetsReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('host-app-failure-read'),
    target: z.string().min(1).max(256),
    after: HostAppFailureEventCursorSchema.nullable().default(null),
    limit: z.number().int().min(1).max(1_000).default(100),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-observation-read'),
    after: NodeReleaseObservationCursorSchema.nullable().default(null),
    limit: z.number().int().min(1).max(500).default(100),
    includeSourceEvidence: z.boolean().optional(),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-plane-read'),
    knownRevision: KnownRevisionSchema,
  }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-ports-read') }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-routes-read') }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-databases-read') }).strict(),
  RequestBaseSchema.extend({ operation: z.literal('node-publications-read') }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-execution-capability-read'),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal(NODE_DEV_STANDS_READ),
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-receipt-read'),
    ...NodeReleaseReceiptReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-log-read'),
    ...NodeReleaseLogReadInputSchema.shape,
  }).strict(),
  RequestBaseSchema.extend({
    operation: z.literal('node-release-live-log-read'),
    ...NodeReleaseLiveLogReadInputSchema.shape,
  }).strict(),
]);
export type ResidentNodeReadRequest = z.infer<typeof ResidentNodeReadRequestSchema>;
export type HostAppsSnapshotReadRequest = Extract<
  ResidentNodeReadRequest,
  { operation: 'host-apps-snapshot' }
>;
