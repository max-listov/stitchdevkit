import path from 'node:path';
import type { HostAppsCatalog } from '../../host-apps/contract.ts';
import {
  CutoverReceiptLimitError,
  committedIdentityLineages,
  readIdentityCutoverReceipts,
} from '../observation/cutover/observation-cutover-history.ts';
import { digest } from '../observation/release-identity.ts';
import { readState } from '../observation/release-state.ts';
import type { IndexState } from '../observation/release-state-schema.ts';
import {
  type NodeIdentityLineagePage,
  NodeIdentityLineagePageSchema,
  type NodeIdentityLineageReadInput,
  NodeIdentityLineageReadInputSchema,
} from './identity-lineage-contract.ts';

/** Catalog-anchored receipts, not display-name or repository similarity. */
export async function readNodeIdentityLineage(input: {
  catalog: HostAppsCatalog;
  ownerStateRoot: string;
  request: NodeIdentityLineageReadInput;
  observationState?: IndexState;
}): Promise<NodeIdentityLineagePage> {
  const request = NodeIdentityLineageReadInputSchema.parse(input.request);
  const schema = 'node-identity-lineage-page/v1';
  try {
    const receipts = await readIdentityCutoverReceipts(input.ownerStateRoot);
    const state =
      input.observationState ??
      (
        await readState(
          path.join(path.dirname(input.ownerStateRoot), 'node-release-observation'),
        )
      ).state;
    const proven = committedIdentityLineages(
      input.catalog,
      receipts,
      state.cutoverHistory,
    );
    if (proven.ambiguous)
      return { schema, status: 'unavailable', reason: 'ambiguous-lineage' };
    const records = proven.lineages
      .map(({ receipt, identity }) => ({
        receiptId: receipt.requestId,
        receiptDigest: digest(receipt),
        sourceIdentity: receipt.sourceIdentity,
        targetIdentity: receipt.targetIdentity,
        currentIdentity: identity,
        committedAt: receipt.committedAt,
        catalogRevision: receipt.catalogRevision,
      }))
      .sort(
        (left, right) =>
          left.catalogRevision - right.catalogRevision ||
          left.receiptId.localeCompare(right.receiptId),
      );
    const revision = digest({ catalogRevision: input.catalog.revision, records });
    const offset = request.after ? Number(request.after.split('_')[2]) : 0;
    if (
      request.after &&
      (request.after.split('_')[1] !== revision || offset > records.length)
    )
      return { schema, status: 'stale-cursor' };
    const page = records.slice(offset, offset + request.limit);
    const complete = offset + page.length === records.length;
    const result = NodeIdentityLineagePageSchema.parse({
      schema,
      status: 'ok',
      revision,
      catalogRevision: input.catalog.revision,
      records: page,
      complete,
      nextCursor: complete ? null : `nil1_${revision}_${offset + page.length}`,
    });
    if (Buffer.byteLength(JSON.stringify(result)) > 262_144)
      return { schema, status: 'unavailable', reason: 'limit-exceeded' };
    return result;
  } catch (error) {
    console.error('node-identity-lineage-unavailable:', error);
    return {
      schema,
      status: 'unavailable',
      reason:
        error instanceof CutoverReceiptLimitError
          ? 'limit-exceeded'
          : 'evidence-unavailable',
    };
  }
}
