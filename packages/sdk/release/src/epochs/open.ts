import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { instantOf } from '../../../quality/src/backlog-contract-corpus.ts';
import { documentStamp } from '../../../quality/src/document-stamp.ts';
import {
  resolveDocumentStampZone,
  type StampEnvironment,
} from '../../../quality/src/document-stamp-zone.ts';
import type { DocumentVocabulary } from '../../../quality/src/document-vocabulary.ts';
import {
  formatEpochParticipantSummary,
  insertJournalParticipant,
  inspectEpochJournalParticipants,
} from '../../../quality/src/epoch-participants.ts';
import {
  type Participant,
  parseParticipantArgument,
  participantForPolicy,
} from '../../../quality/src/participant-identity.ts';
import { participantPolicyOptionsForStamp } from '../../../quality/src/participant-identity-audit.ts';
import { readPassport } from '../../../quality/src/passport.ts';
import { declaredLayout } from '../../../quality/src/passport-content.ts';
import { declaredRepositoryPolicy } from '../../../quality/src/passport-policy.ts';
import type { Passport } from '../../../quality/src/passport-schema.ts';
import {
  type EpochJournal,
  isActiveJournal,
  parseEpochJournal,
} from '../../../src/epoch-journal.ts';
import { epochJournalFileName, splitEpochId } from '../../../src/epoch-journal-header.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  EPOCH_BASELINE_SCHEMA,
  type EpochBaseline,
  type EpochOpenRequest,
} from './baseline-contract.ts';
import { auditNotBeforeOf } from './baseline-store.ts';
import { EpochCliError, EXIT_REFUSED } from './cli-error.ts';
import { JOURNAL_TEMPLATE_FILE, renderJournalTemplate } from './journal-template.ts';
import {
  compareJournalToBaseline,
  describeMismatch,
  describeProblems,
  EPOCH_JOURNAL_DIRECTORY,
  projectJournalVocabulary,
} from './journals.ts';
import { type EpochProbeTarget, runEpochProbe } from './probe.ts';
import { type EpochNodeClient, EpochNodeRefusal, EpochRemoteError } from './remote.ts';
import {
  describeResetOutcome,
  describeResetPreview,
  RE_PREVIEW_ADVICE,
} from './reset-report.ts';

const SUBJECT = /^[a-z][a-z0-9-]*$/;
const DATE_LENGTH = 'YYYY-MM-DD'.length;

interface EpochOpenInput {
  client: EpochNodeClient;
  projectRoot: string;
  identity: ReleaseObservationIdentity;
  journals: readonly EpochJournal[];
  subject: string | undefined;
  cadence: string;
  reset: boolean;
  confirm: string | undefined;
  /** The project's numbers script; after a reset it must run before the epoch starts. */
  probe: string | undefined;
  /** Bound target node facts forwarded to `probe` via environment variables. */
  probeTarget?: EpochProbeTarget;
  /** Opening participant argument (`--participant`), formatted as JSON or key=value pairs. */
  participant?: string;
  /** Explicit project key override (`--project`) for cross-project epoch opens. */
  project?: string;
  /** Environment for resolving the owner timezone file (`$HOME/.config/devkit/owner.json`). */
  environment?: StampEnvironment;
  write: (line: string) => void;
}

function chooseSubject(
  journals: readonly EpochJournal[],
  named: string | undefined,
): string {
  if (named !== undefined) {
    if (!SUBJECT.test(named))
      throw new EpochCliError(`--subject ${named} is not a lowercase slug`);
    return named;
  }
  const known = new Set(journals.flatMap((journal) => journal.header?.subject ?? []));
  const [only] = known;
  if (known.size === 1 && only !== undefined) return only;
  throw new EpochCliError(
    known.size === 0
      ? 'the first epoch of a project names its subject: epoch open --subject <name>'
      : `several subjects have journals (${[...known].join(', ')}); pass --subject`,
  );
}

/** The previous epoch of the subject must be over: closed, with its final record and closing participant when enforced. */
function requirePreviousClosed(
  journals: readonly EpochJournal[],
  subject: string,
  passport: Passport | null,
): string | null {
  const own = journals.filter((journal) => journal.header?.subject === subject);
  const stillActive = own.find(isActiveJournal);
  if (stillActive)
    throw new EpochCliError(
      `${stillActive.header.epochId} is still active: close it first (header \`status: closed\` and the journal's final record section), then open the next epoch`,
    );
  const latest = own
    .filter((journal) => journal.header !== null)
    .sort(
      (left, right) =>
        Date.parse(right.header?.startedAt ?? '') -
        Date.parse(left.header?.startedAt ?? ''),
    )
    .at(0);
  if (!latest) return null;
  if (latest.problems.length > 0 || !latest.finalRecord)
    throw new EpochCliError(
      `${latest.file} does not close its epoch properly:\n${describeProblems(latest.problems)}`,
    );
  const participantFindings = inspectEpochJournalParticipants({
    journal: latest,
    policy: passport === null ? undefined : declaredRepositoryPolicy(passport),
    since: passport?.rules?.epochParticipantSince,
    sessionNameSince: passport?.rules?.participantSessionNameSince,
    modelRequiredSince: passport?.rules?.participantModelRequiredSince,
    projectSince: passport?.rules?.participantProjectSince,
  });
  if (participantFindings.length > 0) {
    throw new EpochCliError(
      `${latest.file} has invalid or incomplete participant attribution:\n${participantFindings.map((finding) => `${finding.file}: ${finding.message}`).join('\n')}`,
    );
  }
  return latest.header?.epochId ?? null;
}

async function resolveOpeningParticipant(input: {
  projectRoot: string;
  passport: Passport | null;
  participant: string | undefined;
  project: string | undefined;
  hostTime: string;
  environment: StampEnvironment;
}): Promise<Participant | undefined> {
  const { projectRoot, passport, participant, project, hostTime, environment } = input;
  const since = passport?.rules?.epochParticipantSince;
  const enforced = since !== undefined && Date.parse(hostTime) >= instantOf(since);
  if (participant === undefined) {
    if (project !== undefined) {
      throw new EpochCliError('--project belongs to --participant');
    }
    if (enforced) {
      throw new EpochCliError(
        `epoch-participant-required: pass --participant to record who opened the epoch (enforced since ${since})`,
      );
    }
    return undefined;
  }
  const policy = passport === null ? undefined : declaredRepositoryPolicy(passport);
  if (policy === undefined) {
    throw new EpochCliError(
      'participant-policy-required: declare identity.policy in .passport.json before recording epoch participants',
    );
  }
  let rawFields: Record<string, string>;
  try {
    rawFields = parseParticipantArgument(participant);
  } catch (cause) {
    throw new EpochCliError(
      cause instanceof Error ? cause.message : String(cause),
      undefined,
      { cause },
    );
  }
  if (rawFields.event !== undefined && rawFields.event !== 'open') {
    throw new EpochCliError(
      `epoch-participant-event-invalid: epoch open records event=open, got event=${rawFields.event}`,
    );
  }
  if (
    project !== undefined &&
    rawFields.project !== undefined &&
    rawFields.project !== project
  ) {
    throw new EpochCliError(
      'participant-project-conflict: --project conflicts with project in --participant',
    );
  }
  const fields: Record<string, string> = {
    role: 'authored',
    ...rawFields,
    event: 'open',
  };
  if (project !== undefined) {
    fields.project = project;
  } else if (
    policy === 'own-private' &&
    fields.name === undefined &&
    fields.project === undefined &&
    passport?.identity.project !== undefined
  ) {
    fields.project = passport.identity.project;
  }
  const governing = passport === null ? null : { directory: projectRoot, passport };
  const zone = await resolveDocumentStampZone({
    file: path.join(projectRoot, JOURNAL_TEMPLATE_FILE),
    governing,
    environment,
  });
  const at = documentStamp(new Date(hostTime), zone.zone);
  try {
    return participantForPolicy(
      fields,
      policy,
      at,
      participantPolicyOptionsForStamp(at, {
        ...(passport?.rules?.participantSessionNameSince === undefined
          ? {}
          : { sessionNameSince: passport.rules.participantSessionNameSince }),
        ...(passport?.rules?.participantModelRequiredSince === undefined
          ? {}
          : { modelRequiredSince: passport.rules.participantModelRequiredSince }),
        ...(passport?.rules?.participantProjectSince === undefined
          ? {}
          : { projectSince: passport.rules.participantProjectSince }),
      }),
    );
  } catch (cause) {
    throw new EpochCliError(
      cause instanceof Error ? cause.message : String(cause),
      undefined,
      { cause },
    );
  }
}

/** Journals write whole seconds: `2026-10-05T04:28:36Z`. */
function instantText(instant: string): string {
  return instant.replace(/\.000Z$/, 'Z');
}

function renderJournal(input: {
  template: string;
  baseline: EpochBaseline;
  /** When the release the baseline names began to serve; `null` when that is not known. */
  releaseActivatedAt: string | null;
  previousEpochId: string | null;
  fieldOrder?: readonly string[];
}): string {
  const { baseline } = input;
  const { subject, date } = splitEpochId(baseline.epochId);
  const rendered = renderJournalTemplate(input.template, {
    epochId: baseline.epochId,
    subject,
    date,
    startedAt: instantText(baseline.startedAt),
    releaseSha: baseline.releaseSha,
    releaseActivatedAt:
      input.releaseActivatedAt === null ? '—' : instantText(input.releaseActivatedAt),
    auditNotBefore: instantText(baseline.auditNotBefore),
    cadence: baseline.cadence ?? '',
    scope: baseline.scope,
    previousEpochId: input.previousEpochId ?? '—',
    openedBy: formatEpochParticipantSummary(baseline.openedBy),
  });
  if (baseline.openedBy === undefined) return rendered;
  return insertJournalParticipant(rendered, baseline.openedBy, input.fieldOrder);
}

/** The rendered journal must parse as a clean active journal that says what the host will say. */
function requireValidJournal(
  text: string,
  baseline: EpochBaseline,
  vocabulary: DocumentVocabulary,
): void {
  const journal = parseEpochJournal(
    text,
    epochJournalFileName(baseline.epochId),
    vocabulary,
  );
  if (!isActiveJournal(journal) || journal.problems.length > 0)
    throw new EpochCliError(
      `${JOURNAL_TEMPLATE_FILE} does not produce an active journal:\n${describeProblems(journal.problems)}`,
    );
  const mismatches = compareJournalToBaseline(journal, baseline);
  if (mismatches.length > 0)
    throw new EpochCliError(
      `${JOURNAL_TEMPLATE_FILE} writes a header that differs from the baseline: ${mismatches.map(describeMismatch).join('; ')}`,
    );
}

/** Preview, then the confirmed reset; `null` when the logs are reset and the open may go on. */
async function resetProjectLogs(input: EpochOpenInput): Promise<number | null> {
  const { client, confirm, write } = input;
  if (confirm === undefined) {
    const preview = await client.previewReset();
    write(describeResetPreview(preview));
    if (preview.blocked.length === 0)
      write(
        `nothing is changed yet; to reset exactly these files: epoch open --reset --confirm ${preview.digest}`,
      );
    return EXIT_REFUSED;
  }
  const outcome = await client.executeReset(confirm).catch((cause: unknown) => {
    if (!(cause instanceof EpochRemoteError)) throw cause;
    throw new EpochCliError(
      `the outcome of the reset is unknown (${cause.message}); ${RE_PREVIEW_ADVICE}`,
      EXIT_REFUSED,
      { cause },
    );
  });
  write(describeResetOutcome(outcome));
  return outcome.status === 'complete' ? null : EXIT_REFUSED;
}

/**
 * After a reset the epoch starts only if the project answers: its numbers script, when it
 * declares one, runs and prints. The processes' own state is checked by the node (online, not
 * restarted); this is the project's side of readiness.
 */
async function requireProjectProbe(input: EpochOpenInput): Promise<void> {
  const probe = await runEpochProbe({
    script: input.probe,
    projectRoot: input.projectRoot,
    ...(input.probeTarget ? { target: input.probeTarget } : {}),
  });
  if (probe.status === 'failed')
    throw new EpochCliError(
      `the logs are reset but the project probe failed (${probe.reason}), so no epoch is recorded: fix the project, then run \`epoch open --reset\` again`,
      EXIT_REFUSED,
    );
}

const SHORT_SHA = 7;

/**
 * The node refused to record the epoch because the release it serves is no longer the one
 * the open began with. After a reset the logs are already empty at the old release; the CLI
 * says so and never resets again by itself.
 */
function servingReleaseChanged(
  cause: unknown,
  releaseSha: string,
  resetDone: boolean,
): EpochCliError | null {
  if (
    !(cause instanceof EpochNodeRefusal) ||
    cause.code !== 'epoch-serving-release-changed'
  )
    return null;
  const short = releaseSha.slice(0, SHORT_SHA);
  return new EpochCliError(
    resetDone
      ? `${cause.message}\nthe logs were already reset while release ${short} served and the epoch is not recorded: open it again with \`epoch open\` without --reset`
      : `${cause.message}\nthe epoch is not recorded: repeat \`epoch open\``,
    EXIT_REFUSED,
    { cause },
  );
}

/**
 * The epoch the host already holds for this subject when no journal records it: a baseline
 * written by an earlier `open` whose journal never landed. It is completed, not replaced.
 */
function unjournaledBaseline(
  journals: readonly EpochJournal[],
  baseline: EpochBaseline | null,
  subject: string,
): EpochBaseline | null {
  if (!baseline || splitEpochId(baseline.epochId).subject !== subject) return null;
  return journals.some((journal) => journal.header?.epochId === baseline.epochId)
    ? null
    : baseline;
}

/**
 * Close one epoch into the next: refuse unless the previous journal is closed, optionally
 * reset the project logs (preview, then `--confirm <digest>`, never a prompt), record the
 * baseline on the host and write the new journal from the project's template.
 *
 * Everything that can be refused is checked before the first change: the previous journal,
 * the template and a rendering of it. The baseline is written after the reset's readiness
 * checks, so the epoch starts when the logs are already clean and the project is up, and
 * the journal is written last from the baseline the host answered with, so the two always
 * say the same `startedAt`.
 *
 * A host that already holds this subject's baseline with no journal (the journal write
 * failed, or the answer to the baseline write was lost) is completed: the epoch id, the
 * release and the start come from that record, never from the host's clock now, the reset
 * is not repeated, and only the journal is written.
 */
export async function openEpoch(input: EpochOpenInput): Promise<number> {
  const { client, projectRoot, write } = input;
  if (input.confirm !== undefined && !input.reset)
    throw new EpochCliError('--confirm belongs to --reset');
  const passport = await readPassport(projectRoot);
  const subject = chooseSubject(input.journals, input.subject);
  const previousEpochId = requirePreviousClosed(input.journals, subject, passport);
  const serving = await client.subject();
  const resumed = unjournaledBaseline(input.journals, await client.baseline(), subject);
  const openedBy =
    resumed?.openedBy ??
    (await resolveOpeningParticipant({
      projectRoot,
      passport,
      participant: input.participant,
      project: input.project,
      hostTime: resumed?.startedAt ?? serving.hostTime,
      environment: input.environment ?? Bun.env,
    }));
  const epochId =
    resumed?.epochId ?? `${subject}/${serving.hostTime.slice(0, DATE_LENGTH)}`;
  if (input.journals.some((journal) => journal.header?.epochId === epochId))
    throw new EpochCliError(
      `${epochId} already has a journal: one epoch per subject and day`,
    );
  const template = await Bun.file(path.join(projectRoot, JOURNAL_TEMPLATE_FILE))
    .text()
    .catch((cause: unknown) => {
      throw new EpochCliError(
        `cannot read ${JOURNAL_TEMPLATE_FILE}; lay the templates down with: epoch init`,
        undefined,
        { cause },
      );
    });
  const request: EpochOpenRequest = {
    epochId,
    subject: input.identity,
    releaseSha: resumed?.releaseSha ?? serving.releaseSha,
    cadence: input.cadence,
    scope: input.reset ? 'project-logs' : 'logical-boundary',
    ...(openedBy === undefined ? {} : { openedBy }),
  };
  const provisional: EpochBaseline = resumed ?? {
    schema: EPOCH_BASELINE_SCHEMA,
    ...request,
    startedAt: serving.hostTime,
    auditNotBefore: auditNotBeforeOf(serving.hostTime),
  };
  const fieldOrder = passport === null ? undefined : declaredLayout(passport).fieldOrder;
  const render = (baseline: EpochBaseline) =>
    renderJournal({
      template,
      baseline,
      releaseActivatedAt:
        baseline.releaseSha === serving.releaseSha ? serving.activatedAt : null,
      previousEpochId,
      fieldOrder,
    });
  const vocabulary = await projectJournalVocabulary(projectRoot);
  requireValidJournal(render(provisional), provisional, vocabulary);

  if (input.reset && !resumed) {
    const refused = await resetProjectLogs(input);
    if (refused !== null) return refused;
    await requireProjectProbe(input);
  }
  const { baseline, outcome } = await client
    .writeBaseline(request)
    .catch((cause: unknown) => {
      throw (
        servingReleaseChanged(cause, request.releaseSha, input.reset && !resumed) ?? cause
      );
    });
  const text = render(baseline);
  requireValidJournal(text, baseline, vocabulary);
  const file = path.join(
    projectRoot,
    EPOCH_JOURNAL_DIRECTORY,
    epochJournalFileName(epochId),
  );
  await writeFile(file, text, { flag: 'wx' });
  write(
    `${outcome} ${epochId} (${baseline.scope}): baseline started ${baseline.startedAt}, journal ${path.relative(projectRoot, file)}`,
  );
  return 0;
}
