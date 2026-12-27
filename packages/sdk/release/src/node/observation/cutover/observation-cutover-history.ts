import { constants } from 'node:fs';
import { open, opendir } from 'node:fs/promises';
import path from 'node:path';
import type { z } from 'zod';
import { lstatOrNull } from '../../../../../src/fs-presence.ts';
import type { ReleaseObservationIdentity } from '../../../contract/observation.ts';
import type { HostAppsCatalog } from '../../../host-apps/contract.ts';
import {
  type HostAppsIdentityCutoverReceipt,
  HostAppsIdentityCutoverReceiptSchema,
} from '../../../host-apps/identity-cutover-contract.ts';
import type { ObservationJournalRecord } from '../observation-event-input.ts';
import { readObservationJournal } from '../observation-journal.ts';
import type { ObservationSourceRecord } from '../observation-source-evidence.ts';
import { digest, identityKey } from '../release-identity.ts';
import type {
  ObservationCutoverHistory,
  RecoveredCutoverHistorySchema,
} from './observation-cutover-history-contract.ts';

/**
 * The receipt directory holds more receipts, or a larger one, than the reader inspects.
 * The lineage read answers `limit-exceeded` for exactly this error and `evidence-unavailable`
 * for every other failure, so the two are told apart by type, never by message.
 */
export class CutoverReceiptLimitError extends Error {
  constructor() {
    super('cutover-receipt-limit-exceeded');
    this.name = 'CutoverReceiptLimitError';
  }
}

export async function readCutoverJournalWithSources(runtimeRoot: string): Promise<{
  records: ObservationJournalRecord[];
  sourceRecords: ObservationSourceRecord[];
}> {
  const records: ObservationJournalRecord[] = [];
  const sourceRecords: ObservationSourceRecord[] = [];
  let afterCursor: string | null = null;
  while (true) {
    const page = await readObservationJournal({ runtimeRoot, afterCursor, limit: 500 });
    if (page.status !== 'ok') throw new Error(`cutover-journal-${page.status}`);
    if (page.sourceRecords.length !== page.records.length)
      throw new Error('cutover-journal-source-record-missing');
    records.push(...page.records);
    sourceRecords.push(...page.sourceRecords);
    if (records.length > 100_000) throw new Error('cutover-journal-too-large');
    if (page.complete) return { records, sourceRecords };
    afterCursor = page.nextCursor;
  }
}

export async function readCutoverJournal(
  runtimeRoot: string,
): Promise<ObservationJournalRecord[]> {
  return (await readCutoverJournalWithSources(runtimeRoot)).records;
}

export async function readIdentityCutoverReceipts(
  ownerStateRoot: string,
): Promise<HostAppsIdentityCutoverReceipt[]> {
  const directory = path.join(ownerStateRoot, 'identity-cutovers', 'receipts');
  const directoryMetadata = await lstatOrNull(directory);
  if (!directoryMetadata) return [];
  if (!directoryMetadata.isDirectory())
    throw new Error('cutover-receipt-directory-invalid');
  // opendir may defer filesystem errors until iteration; absence is checked at its boundary.
  const entries = await opendir(directory);
  const receipts: HostAppsIdentityCutoverReceipt[] = [];
  let inspected = 0;
  for await (const entry of entries) {
    if (++inspected > 4096) throw new CutoverReceiptLimitError();
    const name = entry.name;
    if (!name.endsWith('.json')) continue;
    const handle = await open(
      path.join(directory, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let raw: unknown;
    try {
      const metadata = await handle.stat();
      if (!metadata.isFile() || metadata.size > 65_536)
        throw new CutoverReceiptLimitError();
      const bytes = Buffer.alloc(65_537);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 65_536) throw new CutoverReceiptLimitError();
      raw = JSON.parse(bytes.subarray(0, bytesRead).toString());
    } finally {
      await handle.close();
    }
    const receipt = HostAppsIdentityCutoverReceiptSchema.parse(raw);
    if (name !== `${receipt.requestId}.json`)
      throw new Error('cutover-receipt-name-mismatch');
    receipts.push(receipt);
  }
  return receipts.sort((left, right) => left.requestId.localeCompare(right.requestId));
}

type ObservationLineage = {
  receipt: HostAppsIdentityCutoverReceipt;
  history: ObservationCutoverHistory;
  runtimeRoot: string;
  identity: ReleaseObservationIdentity;
};

/** Only committed chains ending at a catalog-owned deployment can authorize history. */
export function committedIdentityLineages(
  catalog: HostAppsCatalog,
  receipts: HostAppsIdentityCutoverReceipt[],
  recovered: Record<string, z.infer<typeof RecoveredCutoverHistorySchema>> = {},
) {
  const result: (Omit<ObservationLineage, 'history'> & {
    history: ObservationCutoverHistory | undefined;
  })[] = [];
  let ambiguous = false;
  for (const deployment of catalog.deployments) {
    const chain: typeof result = [];
    let identity = deployment.identity;
    let beforeRevision = catalog.revision + 1;
    let expectedRoot = deployment.runtimeRoot;
    while (true) {
      const candidates = receipts
        .filter(
          (receipt) =>
            identityKey(receipt.targetIdentity) === identityKey(identity) &&
            receipt.targetRuntimeRoot === expectedRoot &&
            receipt.catalogRevision < beforeRevision &&
            (beforeRevision !== catalog.revision + 1 ||
              receipt.targetRepositoryId === deployment.repositoryId),
        )
        .sort((left, right) => right.catalogRevision - left.catalogRevision);
      const receipt = candidates[0];
      if (!receipt) break;
      if (candidates[1]?.catalogRevision === receipt.catalogRevision) {
        ambiguous = true;
        chain.length = 0;
        break;
      }
      const restored = recovered[receipt.requestId];
      const history =
        receipt.observationHistory ??
        (restored?.receiptDigest === digest(receipt) ? restored : undefined);
      if (identityKey(receipt.sourceIdentity) === identityKey(receipt.targetIdentity)) {
        ambiguous = true;
        chain.length = 0;
        break;
      }
      chain.push({
        receipt,
        history,
        runtimeRoot: deployment.runtimeRoot,
        identity: deployment.identity,
      });
      if (!history) break;
      identity = receipt.sourceIdentity;
      expectedRoot = history.sourceRuntimeRoot;
      beforeRevision = receipt.catalogRevision;
    }
    result.push(...chain);
  }
  const targets = new Map<string, string>();
  for (const entry of result) {
    const source = entry.receipt.requestId;
    const target = identityKey(entry.identity);
    if (targets.has(source) && targets.get(source) !== target) ambiguous = true;
    targets.set(source, target);
  }
  return { lineages: result, ambiguous };
}

export function observationLineages(
  catalog: HostAppsCatalog,
  receipts: HostAppsIdentityCutoverReceipt[],
  recovered: Record<string, z.infer<typeof RecoveredCutoverHistorySchema>> = {},
): ObservationLineage[] {
  const result = committedIdentityLineages(catalog, receipts, recovered);
  if (result.ambiguous) return [];
  return result.lineages.flatMap((entry) =>
    entry.history ? [{ ...entry, history: entry.history }] : [],
  );
}

export function historicalEventLineage(input: {
  lineages: ObservationLineage[];
  runtimeRoot: string;
  identity: ReleaseObservationIdentity;
  ownerCursor: string;
}): ObservationLineage | undefined {
  return input.lineages.find(
    (lineage) =>
      lineage.runtimeRoot === input.runtimeRoot &&
      identityKey(lineage.receipt.sourceIdentity) === identityKey(input.identity) &&
      lineage.history.throughCursor !== null &&
      input.ownerCursor <= lineage.history.throughCursor,
  );
}
