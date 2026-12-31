import type { z } from 'zod';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { readNodeIdentity } from '../host-apps/node-identity.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  type NodeRelease,
  type ReleaseTransferResult,
  type TransferredRelease,
  TransferredReleaseSchema,
} from './contract.ts';
import {
  type ReleaseFailureNote,
  ReleaseFailureNoteSchema,
} from './failure-note-contract.ts';
import { fillInRelease, isEndedRelease } from './fold.ts';
import { releaseHistoryRoot } from './read.ts';
import { changeReleaseHistory } from './store.ts';

/** A history and the names of the machine it belongs to; those of the machine this runs on without them. */
export interface ReleaseHistoryPlace {
  root?: string;
  ownNames?: readonly string[];
}

/** What a record says, apart from who handed it over and when it was heard. */
export function saidBy({
  transferred: _transferred,
  copy,
  ...release
}: NodeRelease): string {
  return canonicalDigest({
    ...release,
    copy: copy ? { launchedFrom: copy.launchedFrom, lostAt: copy.lostAt } : null,
  });
}

/**
 * The records of a handover, one JSON object to a line, each judged before anything is written. A line
 * that is not one is refused with its number: a handover that lost a record would read as complete.
 */
function parseHandover<T>(text: string, schema: z.ZodType<T>): T[] {
  return text.split('\n').flatMap((line, index) => {
    if (line.trim() === '') return [];
    const refused = (why: string, cause?: unknown) =>
      new CodedError(
        'release-transfer-record-invalid',
        `release-transfer-record-invalid: line ${index + 1}: ${why}`,
        { cause },
      );
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw refused('it is not JSON', error);
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) return [parsed.data];
    const [issue] = parsed.error.issues;
    throw refused(
      `${issue?.path.join('.') || 'record'}: ${issue?.message}`,
      parsed.error,
    );
  });
}

export const parseTransferredReleases = (text: string): TransferredRelease[] =>
  parseHandover(text, TransferredReleaseSchema);

export const parseTransferredNotes = (text: string): ReleaseFailureNote[] =>
  parseHandover(text, ReleaseFailureNoteSchema);

/**
 * Take in releases another keeper of history has. Each keeps the name of the machine it was made on; the
 * ones of this machine, under its name of today or an earlier one, stand among its own. Handing the same
 * records over again adds nothing. What this machine recorded itself stands, and only what it left unsaid is
 * filled in. A copy stays a copy, and `asCopies` makes one of each: they were read from the machine
 * they were made on, which keeps the main record.
 */
export async function acceptTransferredReleases(
  input: {
    records: readonly TransferredRelease[];
    /** Who hands them over. */
    from: string;
    /** They come from the machine they were made on. */
    asCopies?: boolean;
    /** Say what would become of them and write nothing. */
    dryRun?: boolean;
    now?: Date;
  },
  place: ReleaseHistoryPlace = {},
): Promise<ReleaseTransferResult> {
  const names = place.ownNames ?? (await namesOfThisNode());
  const ownNames = new Set(names);
  const now = input.now ?? new Date();
  const dryRun = input.dryRun ?? false;
  return await changeReleaseHistory(
    place.root ?? releaseHistoryRoot(),
    (history) => {
      const counts = { added: 0, updated: 0, known: 0 };
      const at = now.toISOString();
      for (const { nodeId, ...record } of input.records) {
        const present = history.find(record.id, record.identity);
        const launchedFrom = present?.copy?.launchedFrom ?? null;
        const isCopy = Boolean(present?.copy) || input.asCopies === true;
        const release: NodeRelease = {
          /* What only the launching machine knew stays beside the word of the main record. */
          ...(present !== null && launchedFrom !== null
            ? fillInRelease(record, present)
            : record),
          node: ownNames.has(nodeId) ? null : nodeId,
          transferred: { from: input.from, at },
          ...(isCopy && !ownNames.has(nodeId)
            ? { copy: { launchedFrom, heardAt: at, lostAt: null } }
            : {}),
        };
        const recordedHere =
          present !== null && present.transferred === null && !present.copy;
        const kept: NodeRelease = recordedHere
          ? { ...present, ...fillInRelease(present, record) }
          : release;
        /* The main record has its end: there is nothing left to ask its machine. */
        if (kept.copy && isEndedRelease(kept.outcome)) history.ask(kept, null);
        if (present !== null && saidBy(present) === saidBy(kept)) {
          counts.known += 1;
          continue;
        }
        counts[present === null ? 'added' : 'updated'] += 1;
        history.keep(kept);
      }
      return { schema: 'release-history-transfer/v1', ...counts, dryRun };
    },
    { now, dryRun },
  );
}

/** The name of this machine and the ones it had before; none on a machine nobody named. */
export async function knownNamesOfThisNode(): Promise<readonly string[]> {
  const read = await readNodeIdentity(hostAppsPlatformPaths({}).stateRoot);
  return read.status === 'installed'
    ? [read.identity.nodeId, ...read.identity.previousNodeIds]
    : [];
}

async function namesOfThisNode(): Promise<readonly string[]> {
  const names = await knownNamesOfThisNode();
  if (names.length > 0) return names;
  throw new CodedError(
    'release-transfer-node-unnamed',
    `release-transfer-node-unnamed: ${hostAppsPlatformPaths({}).stateRoot} does not name this machine, so nobody can say which of the releases are its own`,
  );
}
