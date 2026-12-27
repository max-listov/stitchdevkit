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
import { fillInRelease } from './fold.ts';
import { releaseHistoryRoot } from './read.ts';
import { changeReleaseHistory } from './store.ts';

/** A history and the names of the machine it belongs to; those of the machine this runs on without them. */
export interface ReleaseHistoryPlace {
  root?: string;
  ownNames?: readonly string[];
}

/** What a record says, apart from who handed it over and when. */
function saidBy({ transferred: _transferred, ...release }: NodeRelease): string {
  return canonicalDigest(release);
}

/**
 * The records of a handover, one JSON object to a line, each judged before anything is written. A line
 * that is not a release is refused with its number: a handover that lost a record would read as complete.
 */
export function parseTransferredReleases(text: string): TransferredRelease[] {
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
    const parsed = TransferredReleaseSchema.safeParse(value);
    if (parsed.success) return [parsed.data];
    const [issue] = parsed.error.issues;
    throw refused(
      `${issue?.path.join('.') || 'record'}: ${issue?.message}`,
      parsed.error,
    );
  });
}

/**
 * Take in releases another keeper of history has. Each keeps the name of the machine it was made on; the
 * ones of this machine, under its name of today or an earlier one, stand among its own. Handing the same
 * records over again adds nothing. What this machine recorded itself stands, and only what it left unsaid is
 * filled in.
 */
export async function acceptTransferredReleases(
  input: {
    records: readonly TransferredRelease[];
    /** Who hands them over. */
    from: string;
    /** Say what would become of them and write nothing. */
    dryRun?: boolean;
    now?: Date;
  },
  place: ReleaseHistoryPlace = {},
): Promise<ReleaseTransferResult> {
  const ownNames = new Set(place.ownNames ?? (await namesOfThisNode()));
  const now = input.now ?? new Date();
  const dryRun = input.dryRun ?? false;
  return await changeReleaseHistory(
    place.root ?? releaseHistoryRoot(),
    (history) => {
      const counts = { added: 0, updated: 0, known: 0 };
      for (const { nodeId, ...record } of input.records) {
        const release: NodeRelease = {
          ...record,
          node: ownNames.has(nodeId) ? null : nodeId,
          transferred: { from: input.from, at: now.toISOString() },
        };
        const present = history.find(release.id, release.identity);
        const kept: NodeRelease =
          present === null || present.transferred !== null
            ? release
            : { ...present, ...fillInRelease(present, record) };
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

async function namesOfThisNode(): Promise<string[]> {
  const { stateRoot } = hostAppsPlatformPaths({});
  const read = await readNodeIdentity(stateRoot);
  if (read.status === 'installed')
    return [read.identity.nodeId, ...read.identity.previousNodeIds];
  throw new CodedError(
    'release-transfer-node-unnamed',
    `release-transfer-node-unnamed: ${read.identityFile} does not name this machine (${read.status}), so nobody can say which of the releases are its own`,
  );
}
