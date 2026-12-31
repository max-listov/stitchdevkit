import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { fileParseMemo } from '../system/file-parse-memo.ts';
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

/** The files of deliveries in a fixed order. */
async function historyFiles(root: string): Promise<string[]> {
  const directory = path.join(root, DELIVERIES_DIRECTORY);
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  return names
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((name) => path.join(directory, name));
}

export async function readHistories(
  root: string,
): Promise<{ histories: KeptDelivery[][]; unreadable: string[] }> {
  const histories: KeptDelivery[][] = [];
  const unreadable: string[] = [];
  for (const file of await historyFiles(root)) {
    const history = await readHistory(file);
    if (history === null) unreadable.push(path.basename(file));
    else if (history.length > 0) histories.push(history);
  }
  return { histories, unreadable };
}

export const openOf = (history: readonly KeptDelivery[]): KeptDelivery | undefined =>
  history.findLast(({ end }) => end === null);

/** What the queue asks of a file of deliveries: the open one, when its runs go first. The rest is not held. */
const goingFirstOf = fileParseMemo<KeptDelivery | null>(256);

/**
 * The open deliveries whose runs go first, by id. The end of a delivery ends the right with it, because the
 * right is asked of the delivery each time a place is given. A file that cannot be read gives no right: the
 * line then stands as it does without deliveries. A file nobody has written since is not parsed again: whoever
 * shows the queue asks once a second, and the hundred deliveries kept for one product are half a megabyte.
 */
export async function deliveriesGoingFirst(
  root: string,
  read: typeof readHistory = readHistory,
): Promise<ReadonlyMap<string, KeptDelivery>> {
  const first = new Map<string, KeptDelivery>();
  for (const file of await historyFiles(root)) {
    const open = await goingFirstOf(file, async () => {
      const found = openOf((await read(file)) ?? []);
      return found?.goesFirst === true ? found : null;
    });
    if (open !== null) first.set(open.id, open);
  }
  return first;
}
