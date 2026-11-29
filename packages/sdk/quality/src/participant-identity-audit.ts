import { z } from 'zod';
import {
  fieldOf,
  frontmatterOf,
  instantOf,
  precedes,
} from './backlog-contract-corpus.ts';
import { TIMESTAMP } from './document-time.ts';
import { participantSchema } from './participant-identity.ts';
import type { RepositoryPolicy } from './repository-content-contract.ts';

const JournalSchema = z.object({ participants: z.array(z.unknown()).optional() });
const EntryTimeSchema = z.object({ at: z.string().optional() });

type RowIssue = { path: PropertyKey[]; message: string };

export type ParticipantIdentityIssue = {
  file: string;
  entry: number;
  field: string;
  message: string;
  disposition: 'enforced' | 'historical' | 'unconfigured';
};

export type ParticipantIdentityAudit = {
  policy: RepositoryPolicy | null;
  since: string | null;
  /** The hour from which a row names its session once, or null while the earlier rule stands. */
  sessionNameSince: string | null;
  /** The hour from which an AI participant row must carry a non-empty `model`, or null. */
  modelRequiredSince: string | null;
  /** The hour from which a private AI participant row must carry `project` (and `title` for opaque app addresses), or null. */
  projectSince: string | null;
  entries: number;
  complete: number;
  incomplete: number;
  unknown: number;
  issues: ParticipantIdentityIssue[];
};

/** Compute active participant schema options for one stamp against declared cutoff timestamps. */
export function participantPolicyOptionsForStamp(
  stamp: string | null,
  cutoffs: {
    sessionNameSince?: string;
    modelRequiredSince?: string;
    projectSince?: string;
  },
): {
  sessionName: boolean;
  requireModel: boolean;
  requireProject: boolean;
} {
  return {
    sessionName:
      cutoffs.sessionNameSince !== undefined &&
      !(stamp !== null && precedes(stamp, cutoffs.sessionNameSince)),
    requireModel:
      cutoffs.modelRequiredSince !== undefined &&
      !(stamp !== null && precedes(stamp, cutoffs.modelRequiredSince)),
    requireProject:
      cutoffs.projectSince !== undefined &&
      !(stamp !== null && precedes(stamp, cutoffs.projectSince)),
  };
}

/** Audit has no repairs, no clock and no inferred historical identities. */
export function inspectParticipantIdentity(input: {
  file: string;
  text: string;
  policy?: RepositoryPolicy;
  since?: string;
  sessionNameSince?: string;
  modelRequiredSince?: string;
  projectSince?: string;
}): ParticipantIdentityAudit {
  const report: ParticipantIdentityAudit = {
    policy: input.policy ?? null,
    since: input.since ?? null,
    sessionNameSince: input.sessionNameSince ?? null,
    modelRequiredSince: input.modelRequiredSince ?? null,
    projectSince: input.projectSince ?? null,
    entries: 0,
    complete: 0,
    incomplete: 0,
    unknown: 0,
    issues: [],
  };
  const header = frontmatterOf(input.text);
  if (header.trim() === '') return report;
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(header);
  } catch {
    // The backlog syntax lane reports unreadable YAML; an unreadable journal is not empty.
    report.issues.push({
      file: input.file,
      entry: 0,
      field: 'participants',
      message: 'frontmatter is unreadable',
      disposition: 'unconfigured',
    });
    return report;
  }
  const dispositionFor = (recorded: string | null) =>
    input.since === undefined || input.policy === undefined
      ? 'unconfigured'
      : recorded !== null && precedes(recorded, input.since)
        ? 'historical'
        : 'enforced';
  const journal = JournalSchema.safeParse(raw);
  if (!journal.success) {
    report.issues.push({
      file: input.file,
      entry: 0,
      field: 'participants',
      message: 'participants must be an array',
      disposition: dispositionFor(fieldOf(input.text, 'created')),
    });
    return report;
  }
  /*
   * The journal is append-only, so each row is dated no earlier than the row above it. The
   * comparison is between instants, because one journal may mix `+07:00`, `+00:00` and
   * `+0000`; a row whose `at` names no instant is neither compared nor used as the row
   * above. The threshold that decides whether the row is enforced is the NEW row's own date.
   */
  let above: { at: string; instant: number } | null = null;
  for (const [index, entry] of (journal.data.participants ?? []).entries()) {
    report.entries += 1;
    const at = EntryTimeSchema.safeParse(entry).data?.at;
    // A dated entry is authoritative. A document's updated stamp never redates its journal.
    const recorded =
      at !== undefined && TIMESTAMP.test(at) ? at : fieldOf(input.text, 'created');
    const disposition = dispositionFor(recorded);
    const instant = at !== undefined && TIMESTAMP.test(at) ? instantOf(at) : Number.NaN;
    /* A row is judged by the rule in force at its own date; the earlier rule still stands before it. */
    const policyOptions = participantPolicyOptionsForStamp(recorded, {
      ...(input.sessionNameSince === undefined
        ? {}
        : { sessionNameSince: input.sessionNameSince }),
      ...(input.modelRequiredSince === undefined
        ? {}
        : { modelRequiredSince: input.modelRequiredSince }),
      ...(input.projectSince === undefined ? {} : { projectSince: input.projectSince }),
    });
    const parsed =
      input.policy === undefined
        ? null
        : participantSchema(input.policy, policyOptions).safeParse(entry);
    const found: RowIssue[] =
      parsed === null
        ? [
            {
              path: ['policy'],
              message:
                'repository identity.policy is not declared; completeness is unknown',
            },
          ]
        : parsed.success
          ? []
          : [...parsed.error.issues];
    if (above !== null && at !== undefined && instant < above.instant)
      found.push({
        path: ['at'],
        message: `participants are append-only in time order: this row is dated ${at}, earlier than the row above it (${above.at}); a row is appended with the time it was written`,
      });
    if (!Number.isNaN(instant) && at !== undefined) above = { at, instant };
    if (parsed === null) report.unknown += 1;
    else if (found.length === 0) report.complete += 1;
    else report.incomplete += 1;
    for (const issue of found)
      report.issues.push({
        file: input.file,
        entry: index + 1,
        field: issue.path.join('.') || 'entry',
        message: issue.message,
        disposition,
      });
  }
  return report;
}
