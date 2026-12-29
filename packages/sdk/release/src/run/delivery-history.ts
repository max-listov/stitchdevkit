import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { DeliveryHistorySchema, type KeptDelivery } from './delivery-contract.ts';

/** The deliveries of a node as files, one for each product to each machine, beside the runs they are made of. */

/** The readers of `history/` itself take only its files. */
export const DELIVERIES_DIRECTORY = path.join('history', 'deliveries');
const MAX_FILE_BYTES = 64 * 1_024 * 1_024;

export interface DeliveryName {
  readonly project: string;
  readonly product: string;
  readonly machine: string;
}

export const deliveryFile = (
  root: string,
  { project, product, machine }: DeliveryName,
): string =>
  path.join(
    root,
    DELIVERIES_DIRECTORY,
    `${canonicalDigest({ project, product, machine })}.json`,
  );

export async function readHistory(file: string): Promise<KeptDelivery[] | null> {
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, MAX_FILE_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return [];
  const read = DeliveryHistorySchema.safeParse(
    parseJsonOrNull(new TextDecoder().decode(bytes)),
  );
  return read.success ? read.data.deliveries : null;
}

export async function readHistories(
  root: string,
): Promise<{ histories: KeptDelivery[][]; unreadable: string[] }> {
  const directory = path.join(root, DELIVERIES_DIRECTORY);
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  const histories: KeptDelivery[][] = [];
  const unreadable: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const history = await readHistory(path.join(directory, name));
    if (history === null) unreadable.push(name);
    else if (history.length > 0) histories.push(history);
  }
  return { histories, unreadable };
}

export const openOf = (history: readonly KeptDelivery[]): KeptDelivery | undefined =>
  history.findLast(({ end }) => end === null);

/**
 * The open deliveries whose runs go first, by id. The end of a delivery ends the right with it, because the
 * right is asked of the delivery each time a place is given. A file that cannot be read gives no right: the
 * line then stands as it does without deliveries.
 */
export async function deliveriesGoingFirst(
  root: string,
): Promise<ReadonlyMap<string, KeptDelivery>> {
  const { histories } = await readHistories(root);
  return new Map(
    histories.flatMap((history) => {
      const open = openOf(history);
      return open?.goesFirst === true ? [[open.id, open] as const] : [];
    }),
  );
}
