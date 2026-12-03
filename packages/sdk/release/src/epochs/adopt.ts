import type { EpochJournal } from '../../../src/epoch-journal.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { EpochOpenRequest } from './baseline-contract.ts';
import { EpochCliError, EXIT_REFUSED } from './cli-error.ts';
import {
  activeJournalOf,
  compareJournalToBaseline,
  describeMismatch,
} from './journals.ts';
import type { EpochNodeClient } from './remote.ts';

const FULL_SHA_LENGTH = 40;

interface EpochAdoptInput {
  client: EpochNodeClient;
  identity: ReleaseObservationIdentity;
  journals: readonly EpochJournal[];
  subject: string | undefined;
  write: (line: string) => void;
}

/** The baseline stores the full commit id; a journal may abbreviate it, and the serving release can complete it. */
function fullReleaseSha(header: string, serving: string): string {
  if (serving.startsWith(header)) return serving;
  if (header.length === FULL_SHA_LENGTH) return header;
  throw new EpochCliError(
    `the journal writes releaseSha ${header}, an abbreviation of a release the node does not serve now: write the full ${FULL_SHA_LENGTH}-character commit id in its header`,
  );
}

/**
 * Record the host baseline of an epoch that already has an active journal: the journal
 * header is the source, every field of it, and the host does not restamp `startedAt`.
 * No journal is written. The same journal adopts to the same record, so a repeat changes
 * nothing, and a journal edited since is refused by field name; `epoch check` then agrees.
 */
export async function adoptEpoch(input: EpochAdoptInput): Promise<number> {
  const journal = activeJournalOf(input.journals, input.subject);
  const { header } = journal;
  const serving = await input.client.subject();
  const request: EpochOpenRequest = {
    epochId: header.epochId,
    subject: input.identity,
    releaseSha: fullReleaseSha(header.releaseSha, serving.releaseSha),
    startedAt: new Date(header.startedAt).toISOString(),
    auditNotBefore: new Date(header.auditNotBefore).toISOString(),
    cadence: header.cadence,
    scope: header.scope,
  };
  const { baseline, outcome } = await input.client.writeBaseline(request);
  const mismatches = compareJournalToBaseline(journal, baseline, input.identity);
  if (mismatches.length > 0) {
    input.write(
      `adopted ${header.epochId} but the baseline differs from the journal: ${mismatches.map(describeMismatch).join('; ')}`,
    );
    return EXIT_REFUSED;
  }
  input.write(
    `${outcome === 'unchanged' ? 'unchanged' : 'adopted'} ${header.epochId} (${baseline.scope}): baseline started ${baseline.startedAt}, journal ${journal.file} left as written`,
  );
  return 0;
}
