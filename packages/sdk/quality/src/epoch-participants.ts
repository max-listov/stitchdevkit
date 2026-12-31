import { z } from 'zod';
import type { EpochJournal } from '../../src/epoch-journal.ts';
import { splitFrontmatter } from '../../src/frontmatter.ts';
import { instantOf } from './backlog-contract-corpus.ts';
import { openJournal, participantEntry } from './document-stamp-journal.ts';
import { TIMESTAMP } from './document-time.ts';
import {
  EPOCH_PARTICIPANT_EVENT,
  type Participant,
  parseEpochSliceEvent,
  participantSchema,
} from './participant-identity.ts';
import { participantPolicyOptionsForStamp } from './participant-identity-audit.ts';
import type { RepositoryPolicy } from './repository-content-contract.ts';
import { DEFAULT_FIELD_ORDER } from './repository-layout-schema.ts';

export type EpochParticipantRule =
  | 'epoch-participant-policy-required'
  | 'epoch-participant-missing'
  | 'epoch-participant-invalid';

interface EpochParticipantFinding {
  file: string;
  line: number | null;
  rule: EpochParticipantRule;
  message: string;
}

const RawParticipantsSchema = z.object({
  participants: z.unknown().optional(),
});
const EntryMetaSchema = z.object({
  at: z.string().optional(),
  event: z.string().optional(),
});

/** Human-readable single-line attribution for an epoch journal header table. */
export function formatEpochParticipantSummary(
  participant: Participant | undefined,
): string {
  if (participant === undefined) return '—';
  if (participant.name !== undefined) {
    return `${participant.name} · ${participant.at}`;
  }
  const route =
    participant.address && participant.title
      ? `${participant.address} (${participant.title})`
      : (participant.address ?? participant.title);
  const parts = [
    participant.harness,
    participant.model && participant.model.trim() !== '' ? participant.model : undefined,
    route,
    participant.project,
    participant.at,
  ].filter((part): part is string => part !== undefined && part !== '');
  return parts.length > 0 ? parts.join(' · ') : '—';
}

/** Inject a canonical block-YAML `participants` entry into a freshly rendered epoch journal. */
export function insertJournalParticipant(
  journalText: string,
  participant: Participant,
  fieldOrder: readonly string[] = DEFAULT_FIELD_ORDER,
): string {
  const split = splitFrontmatter(journalText);
  if (split.status !== 'present' || split.crlf) {
    throw new Error('epoch-journal-frontmatter-missing');
  }
  const lines = [...split.lines];
  const header = lines.slice(1, split.end);
  const parsedHeader = RawParticipantsSchema.parse(Bun.YAML.parse(header.join('\n')));
  const { last, indent } = openJournal({
    header,
    fieldOrder,
    declared: Object.hasOwn(parsedHeader, 'participants'),
  });
  const entry = participantEntry(participant, participant.at, indent);
  return [
    lines[0],
    ...header.slice(0, last + 1),
    ...entry,
    ...header.slice(last + 1),
    ...lines.slice(split.end),
  ].join('\n');
}

interface EpochParticipantCheckInput {
  journal: EpochJournal;
  policy: RepositoryPolicy | undefined;
  since: string | undefined;
  sessionNameSince?: string;
  modelRequiredSince?: string;
  projectSince?: string;
}

function validateEntries(input: {
  file: string;
  entries: readonly unknown[];
  policy: RepositoryPolicy;
  sessionNameSince?: string;
  modelRequiredSince?: string;
  projectSince?: string;
}): EpochParticipantFinding[] {
  const findings: EpochParticipantFinding[] = [];
  let above: { at: string; instant: number } | null = null;
  for (const [index, entry] of input.entries.entries()) {
    const at = EntryMetaSchema.safeParse(entry).data?.at;
    const hasStamp = at !== undefined && TIMESTAMP.test(at);
    const instant = hasStamp ? instantOf(at) : Number.NaN;
    const policyOptions = participantPolicyOptionsForStamp(hasStamp ? at : null, {
      ...(input.sessionNameSince === undefined
        ? {}
        : { sessionNameSince: input.sessionNameSince }),
      ...(input.modelRequiredSince === undefined
        ? {}
        : { modelRequiredSince: input.modelRequiredSince }),
      ...(input.projectSince === undefined ? {} : { projectSince: input.projectSince }),
    });
    const parsed = participantSchema(input.policy, policyOptions).safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        findings.push({
          file: input.file,
          line: null,
          rule: 'epoch-participant-invalid',
          message: `participants[${index + 1}].${issue.path.join('.') || 'entry'}: ${issue.message}`,
        });
      }
    }
    if (above !== null && hasStamp && instant < above.instant) {
      findings.push({
        file: input.file,
        line: null,
        rule: 'epoch-participant-invalid',
        message: `participants[${index + 1}].at: participants are append-only in time order (${at} is earlier than ${above.at})`,
      });
    }
    if (!Number.isNaN(instant) && at !== undefined) above = { at, instant };
  }
  return findings;
}

/**
 * Validate an epoch journal's `participants` journal through the shared `participantSchema(policy)`.
 *
 * - Journals started at or after `since` must carry valid opening (`event: open`), per-slice
 *   (`event: slice:<N>`) and closing (`event: close`, for closed journals) entries.
 * - Journals started before `since` remain historical without missing-entry failures.
 * - Public and client repositories always refuse private routing fields (`address`, `title`,
 *   `project`) whenever a journal carries `participants`.
 */
export function inspectEpochJournalParticipants(
  input: EpochParticipantCheckInput,
): EpochParticipantFinding[] {
  const { journal, policy, since } = input;
  if (journal.header === null) return [];
  const startedMs = Date.parse(journal.header.startedAt);
  const enforced =
    since !== undefined && !Number.isNaN(startedMs) && startedMs >= instantOf(since);

  if (!enforced) {
    if (policy === undefined || policy === 'own-private' || journal.frontmatter === null)
      return [];
    let raw: unknown;
    try {
      raw = Bun.YAML.parse(journal.frontmatter);
    } catch {
      // tolerates: malformed frontmatter on a pre-cutoff journal is not enforced by participant policy checks.
      return [];
    }
    const field = RawParticipantsSchema.safeParse(raw);
    if (!field.success || !Array.isArray(field.data.participants)) return [];
    return validateEntries({
      file: journal.file,
      entries: field.data.participants,
      policy,
    });
  }

  if (policy === undefined) {
    return [
      {
        file: journal.file,
        line: null,
        rule: 'epoch-participant-policy-required',
        message: 'epochParticipantSince requires identity.policy in .passport.json',
      },
    ];
  }
  if (journal.frontmatter === null) {
    return [
      {
        file: journal.file,
        line: null,
        rule: 'epoch-participant-missing',
        message: `epoch journal started at ${journal.header.startedAt} (at or after ${since}) must carry participants`,
      },
    ];
  }
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(journal.frontmatter);
  } catch {
    return [
      {
        file: journal.file,
        line: null,
        rule: 'epoch-participant-invalid',
        message: 'frontmatter YAML cannot be parsed to inspect participants',
      },
    ];
  }
  const container = RawParticipantsSchema.safeParse(raw);
  const rawEntries = container.success ? container.data.participants : undefined;
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
    return [
      {
        file: journal.file,
        line: null,
        rule: 'epoch-participant-missing',
        message: `epoch journal started at ${journal.header.startedAt} (at or after ${since}) must record append-only participants`,
      },
    ];
  }

  const findings = validateEntries({
    file: journal.file,
    entries: rawEntries,
    policy,
    sessionNameSince: input.sessionNameSince,
    modelRequiredSince: input.modelRequiredSince,
    projectSince: input.projectSince,
  });

  let hasOpen = false;
  let hasClose = false;
  const seenSlices = new Set<number>();
  for (const entry of rawEntries) {
    const event = EntryMetaSchema.safeParse(entry).data?.event;
    if (event === undefined || !EPOCH_PARTICIPANT_EVENT.test(event)) continue;
    if (event === 'open') hasOpen = true;
    else if (event === 'close') hasClose = true;
    else {
      const sliceNumber = parseEpochSliceEvent(event);
      if (sliceNumber !== null) seenSlices.add(sliceNumber);
    }
  }

  if (!hasOpen) {
    findings.push({
      file: journal.file,
      line: null,
      rule: 'epoch-participant-missing',
      message: 'epoch journal lacks an opening participant entry (event: open)',
    });
  }
  for (const slice of journal.slices) {
    if (!seenSlices.has(slice.n)) {
      findings.push({
        file: journal.file,
        line: slice.line,
        rule: 'epoch-participant-missing',
        message: `Slice ${slice.n} lacks a conducting participant entry (event: slice:${slice.n})`,
      });
    }
  }
  if (journal.header.status === 'closed' && !hasClose) {
    findings.push({
      file: journal.file,
      line: null,
      rule: 'epoch-participant-missing',
      message: 'closed epoch journal lacks a closing participant entry (event: close)',
    });
  }
  if (journal.header.status === 'active') {
    if (hasClose) {
      findings.push({
        file: journal.file,
        line: null,
        rule: 'epoch-participant-invalid',
        message:
          'active epoch journal carries a closing participant entry (event: close)',
      });
    }
    const existingSlices = new Set(journal.slices.map((slice) => slice.n));
    for (const recordedSlice of seenSlices) {
      if (!existingSlices.has(recordedSlice)) {
        findings.push({
          file: journal.file,
          line: null,
          rule: 'epoch-participant-invalid',
          message: `participants records event slice:${recordedSlice}, which matches no slice in the journal`,
        });
      }
    }
  }
  return findings;
}
