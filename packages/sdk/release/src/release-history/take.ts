import { z } from 'zod';
import {
  type NodeRelease,
  type NodeReleaseHistoryPage,
  type NodeReleaseHistoryReadInput,
  type TransferredRelease,
  TransferredReleaseSchema,
} from './contract.ts';
import { loseReleaseCopy } from './copy.ts';
import {
  changeReleaseHistory,
  countReleasesOf,
  markTakenFrom,
  readUnfinishedCopies,
} from './store.ts';
import { acceptTransferredReleases } from './transfer.ts';

/*
 * The history of a machine goes with the machine. One that stays reads the releases of the others and keeps a
 * copy of each, so they are known here when their machine is switched off, given back or lost.
 */

/** A page of the history of another machine; it throws when the machine does not answer. */
export type ReadOtherHistory = (
  question: NodeReleaseHistoryReadInput,
) => Promise<NodeReleaseHistoryPage>;

export interface TakenReleases {
  readonly node: string;
  readonly added: number;
  readonly updated: number;
  /** Releases this version cannot read. They are asked for again until it can. */
  readonly unread: number;
  /** How many releases made on that machine are kept here now. */
  readonly kept: number;
}

/*
 * A machine of a later version may say what this one has no word for. Such a release is left where it is and
 * asked for again, and the ones beside it are taken.
 */
const ReadReleaseSchema = z.object(TransferredReleaseSchema.shape);

/** The releases a page says were made on the machine that answered; what it keeps of others is not its own. */
function madeThere(
  page: NodeReleaseHistoryPage,
  node: string,
): { records: TransferredRelease[]; unread: number } {
  const own = page.releases.filter((release) => release.node === null);
  const records = own.flatMap((release) => {
    const read = ReadReleaseSchema.safeParse({
      ...release,
      purpose: release.purpose ?? null,
      contents: release.contents ?? [],
      workItems: release.workItems ?? [],
      nodeId: node,
    });
    return read.success ? [read.data] : [];
  });
  return { records, unread: own.length - records.length };
}

/**
 * Take in what the history of `node` says since it was read last, everything the first time. `node` is the
 * name this machine reaches it by, and the copies carry it.
 */
export async function takeReleases(input: {
  root: string;
  ownNames: readonly string[];
  node: string;
  read: ReadOtherHistory;
}): Promise<TakenReleases> {
  const { root, node, read } = input;
  let added = 0;
  let updated = 0;
  let unread = 0;
  const keep = async (page: NodeReleaseHistoryPage): Promise<void> => {
    const { records, unread: here } = madeThere(page, node);
    unread += here;
    if (records.length === 0) return;
    const result = await acceptTransferredReleases(
      { records, from: node, asCopies: true },
      { root, ownNames: input.ownNames },
    );
    added += result.added;
    updated += result.updated;
  };
  let after = await markTakenFrom(root, node);
  for (;;) {
    const page = await read({ after, texts: true });
    await keep(page);
    const { mark } = page;
    if (mark !== null && unread === 0)
      await changeReleaseHistory(root, (history) => history.took(node, mark));
    if (page.releases.length >= page.total || mark === after) break;
    after = mark;
  }
  /* A copy that lost its machine is asked for by its number: nothing about it may have changed there since. */
  for (const { id, copy } of await readUnfinishedCopies(root, node))
    if (copy?.lostAt) await keep(await read({ id, texts: true }));
  return { node, added, updated, unread, kept: await countReleasesOf(root, node) };
}

/** Nobody can say how the unfinished releases of a machine that does not answer go on. */
export async function loseReleasesOf(
  root: string,
  node: string,
  now = new Date(),
): Promise<void> {
  const lost = (await readUnfinishedCopies(root, node))
    .map((copy) => ({ copy, after: loseReleaseCopy(copy, now) }))
    .filter(({ copy, after }) => copy !== after)
    .map(({ after }): NodeRelease => after);
  if (lost.length > 0)
    await changeReleaseHistory(root, (history) => {
      for (const release of lost) history.keep(release);
    });
}
