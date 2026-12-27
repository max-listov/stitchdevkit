import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../../src/fs-presence.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import { CleanupReportSchema } from '../../engine/cleanup-schema.ts';
import { ReleaseGcIntentSchema } from '../../engine/gc-status.ts';
import {
  defaultHostAppsCatalogFile,
  readHostAppsCatalog,
} from '../../host-apps/catalog.ts';
import {
  MaintenanceEvidenceIndexSchema,
  maintenanceEvidenceDigest,
  maintenanceEvidenceIndexPath,
  maintenanceEvidenceReferenceMatches,
} from '../release/maintenance-evidence.ts';

const ReferenceSchema = z.string().regex(/^nmr1_[A-Za-z0-9_-]{43}$/);
const NodeMaintenanceReceiptReadInputSchema = z.strictObject({
  reference: ReferenceSchema,
  maxBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
});
const NodeMaintenanceReceiptReadResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('node-maintenance-receipt-read/v1'),
    status: z.literal('resolved'),
    reference: ReferenceSchema,
    identity: ReleaseObservationIdentitySchema,
    sha: GitShaSchema,
    intentId: z.uuid(),
    evidenceDigest: Sha256HexSchema,
    report: CleanupReportSchema,
  }),
  z.strictObject({
    schema: z.literal('node-maintenance-receipt-read/v1'),
    status: z.enum([
      'unknown-reference',
      'expired-reference',
      'corrupt-record',
      'unavailable',
    ]),
  }),
  z.strictObject({
    schema: z.literal('node-maintenance-receipt-read/v1'),
    status: z.literal('oversized'),
    maxBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
  }),
]);
type NodeMaintenanceReceiptReadResult = z.infer<
  typeof NodeMaintenanceReceiptReadResultSchema
>;

async function readBoundedJson(
  target: string,
  maxBytes: number,
): Promise<
  | { status: 'ok'; value: unknown }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'oversized'; observedBytes: number }
> {
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
    (error: unknown) => {
      if (isMissing(error)) {
        return null;
      }
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'ELOOP' || error.code === 'ENOTDIR')
      ) {
        return false;
      }
      throw error;
    },
  );
  if (handle === null) return { status: 'missing' };
  if (handle === false) return { status: 'invalid' };
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: 'invalid' };
    if (stat.size > maxBytes) return { status: 'oversized', observedBytes: stat.size };
    try {
      return { status: 'ok', value: JSON.parse(await handle.readFile('utf8')) };
    } catch {
      return { status: 'invalid' };
    }
  } finally {
    await handle.close();
  }
}

export async function readNodeMaintenanceReceipt(input: {
  reference: string;
  maxBytes?: number;
  catalogFile?: string;
}): Promise<NodeMaintenanceReceiptReadResult> {
  const request = NodeMaintenanceReceiptReadInputSchema.parse({
    reference: input.reference,
    maxBytes: input.maxBytes,
  });
  // tolerates: a catalog that cannot be read; the result is status "unavailable", which is exactly that.
  const catalog = await readHostAppsCatalog(
    input.catalogFile ?? defaultHostAppsCatalogFile(),
  ).catch(() => null);
  if (!catalog) {
    return { schema: 'node-maintenance-receipt-read/v1', status: 'unavailable' };
  }
  let resolved: NodeMaintenanceReceiptReadResult | null = null;
  for (const deployment of catalog.deployments) {
    const indexRead = await readBoundedJson(
      maintenanceEvidenceIndexPath(deployment.runtimeRoot, request.reference),
      16_384,
    );
    if (indexRead.status === 'missing') continue;
    if (indexRead.status !== 'ok') {
      return { schema: 'node-maintenance-receipt-read/v1', status: 'corrupt-record' };
    }
    const index = MaintenanceEvidenceIndexSchema.safeParse(indexRead.value);
    if (!index.success || index.data.reference !== request.reference) {
      return { schema: 'node-maintenance-receipt-read/v1', status: 'corrupt-record' };
    }
    const receiptRead = await readBoundedJson(
      path.join(
        deployment.runtimeRoot,
        'state/runtime/maintenance/receipts',
        `${index.data.sha}.json`,
      ),
      request.maxBytes,
    );
    if (receiptRead.status === 'missing') {
      return {
        schema: 'node-maintenance-receipt-read/v1',
        status: 'expired-reference',
      };
    }
    if (receiptRead.status === 'oversized') {
      return {
        schema: 'node-maintenance-receipt-read/v1',
        status: 'oversized',
        maxBytes: request.maxBytes,
        observedBytes: receiptRead.observedBytes,
      };
    }
    if (receiptRead.status !== 'ok') {
      return { schema: 'node-maintenance-receipt-read/v1', status: 'corrupt-record' };
    }
    const receipt = ReleaseGcIntentSchema.safeParse(receiptRead.value);
    const report = receipt.success ? receipt.data.report : null;
    if (
      !receipt.success ||
      receipt.data.sha !== index.data.sha ||
      receipt.data.intentId !== index.data.intentId ||
      !report ||
      !maintenanceEvidenceReferenceMatches(report) ||
      maintenanceEvidenceDigest(report) !== index.data.evidenceDigest
    ) {
      return { schema: 'node-maintenance-receipt-read/v1', status: 'corrupt-record' };
    }
    const candidate = NodeMaintenanceReceiptReadResultSchema.parse({
      schema: 'node-maintenance-receipt-read/v1',
      status: 'resolved',
      reference: request.reference,
      identity: deployment.identity,
      sha: receipt.data.sha,
      intentId: receipt.data.intentId,
      evidenceDigest: index.data.evidenceDigest,
      report,
    });
    if (resolved) {
      return { schema: 'node-maintenance-receipt-read/v1', status: 'unavailable' };
    }
    resolved = candidate;
  }
  return (
    resolved ?? {
      schema: 'node-maintenance-receipt-read/v1',
      status: 'unknown-reference',
    }
  );
}
