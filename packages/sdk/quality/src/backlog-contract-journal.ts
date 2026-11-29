import { z } from 'zod';
import { frontmatterOf, precedes } from './backlog-contract-corpus.ts';
import { type BacklogStage, splitReferenceValue } from './backlog-reference.ts';
import type { DocumentVocabulary } from './document-vocabulary.ts';
import { splitExecutorProse } from './executor-prose.ts';
import { type Participant, ParticipantFieldsSchema } from './participant-identity.ts';
import { readReleaseRequirements } from './release-requirements.ts';
import { parseTaskBody } from './task-body.ts';
import { closedRecordHasOutcome } from './task-body-contract.ts';
import { readTaskWaitingOn } from './task-waiting-on.ts';

/**
 * The participants log: who is named, and how.
 *
 * A journal is read wherever it is written — a task, an architecture note,
 * anything carrying the field — which is why this lane is not behind the stage
 * guard the header rules sit behind. What it knows is narrow on purpose: who
 * appears, whether an author appears at all, and how a signature written as one
 * string becomes the fields it always was.
 */

/** Only the two members this contract asks about; anything else is the author's. */
const ParticipantsSchema = z.object({
  participants: z
    .array(
      ParticipantFieldsSchema.partial()
        .extend({
          who: z.string().optional(),
        })
        .strip(),
    )
    .optional(),
});
const TaskHandoffReferenceSchema = z.strictObject({
  workItemId: z.uuid(),
  handoffId: z.uuid(),
});
type TaskHandoffReference = z.infer<typeof TaskHandoffReferenceSchema>;
const HandoffDocumentSchema = TaskHandoffReferenceSchema.loose();

/** A native task route is recorded by identity, never inferred from the participant's title. */
export function handoffReferenceOf(
  frontmatter: string,
): TaskHandoffReference | undefined {
  let header: unknown;
  try {
    header = Bun.YAML.parse(frontmatter);
  } catch {
    // tolerates: a header that is not valid YAML; it names no handoff, and the header check reports the damage itself.
    return undefined;
  }
  const parsed = HandoffDocumentSchema.safeParse(header);
  return parsed.success
    ? { workItemId: parsed.data.workItemId, handoffId: parsed.data.handoffId }
    : undefined;
}

/**
 * The `participants` log, read by the parser that already validated the block.
 *
 * It used to be read line by line, which understood the block form the canon
 * shows and not the flow form — `- {role: …, who: …}` — although both are
 * valid YAML and both produce the same structure. So a file that carried the
 * field was reported as missing it, and "absent" and "written the other way"
 * printed the same sentence: the author went to add a field that was already
 * there. The frontmatter is known to parse by the time this runs, because a
 * block that does not is its own finding.
 */
/**
 * One journal entry, with the two identity fields as well as the three facts the
 * older readers wanted.
 *
 * `address` and `title` were parsed and then dropped on the way out, so every caller
 * could see who contributed and none could see where to answer — which is how a
 * handover with no address went unnoticed by a contract that had the field in its
 * schema all along.
 */
export type JournalEntry = Required<Omit<Participant, 'event'>> & {
  who: string;
  event?: string;
};

export function participantsOf(frontmatter: string): JournalEntry[] {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(frontmatter);
  } catch {
    // tolerates: a header that is not valid YAML; it lists no participants, and the header check reports the damage itself.
    return [];
  }
  const entries = ParticipantsSchema.safeParse(parsed);
  if (!entries.success) return [];
  return (entries.data.participants ?? []).map((entry) => ({
    role: entry.role ?? '',
    who: entry.who ?? '',
    harness: entry.harness ?? '',
    model: entry.model ?? '',
    name: entry.name ?? '',
    at: entry.at ?? '',
    address: entry.address ?? '',
    title: entry.title ?? '',
    project: entry.project ?? '',
    ...(entry.event === undefined ? {} : { event: entry.event }),
  }));
}

/**
 * Handovers nobody can answer: the entry that says the task changed hands, with a
 * name in `title` and no `address`.
 *
 * `title` exists for an executor that has no address — a desktop task, a session in a
 * system with no routing — and it is the right field exactly then. On the entry that
 * hands work over it is the wrong one, because that entry is the return address: the
 * receiver finishes the work and has to say so to somebody, and a title is a name to
 * read rather than a place to send. The two fields are one character apart in a
 * template and carry the same value in practice, which is why this is not caught by
 * eye.
 *
 * Measured, on the handover that produced this rule: three tasks arrived in one
 * backlog in eight hours, two with `address` on the handover entry and one with
 * `title`. The result of the third went to the session whose reply command happened
 * to be in the receiver's context — a different session, a different task, on a
 * thread where the protocol is one letter per result. The address was in that
 * document, one line above, on `authored`; what made the mistake possible was that
 * nothing ever refused a handover with no place to answer.
 *
 * Never a repair. The address is a fact about the sender that the receiver does not
 * know and must not invent — deriving it from the title would be exactly the guess
 * this refuses.
 */
export function unanswerableHandovers(
  participants: readonly { role: string; address: string; title: string }[],
  handoff?: TaskHandoffReference,
): { role: string; title: string }[] {
  if (handoff && TaskHandoffReferenceSchema.safeParse(handoff).success) return [];
  return participants
    .filter(
      (entry) =>
        entry.role === 'handed-over' && entry.address === '' && entry.title !== '',
    )
    .map((entry) => ({ role: entry.role, title: entry.title }));
}

const DependsOnFieldSchema = z.object({
  'depends-on': z.union([z.string(), z.array(z.string())]).optional(),
});

function hasMachineBlocker(text: string): boolean {
  const header = frontmatterOf(text);
  if (header.trim() === '') return false;
  const waiting = readTaskWaitingOn(header);
  if (waiting.status === 'valid' && waiting.accepted.length > 0) return true;
  const releaseReq = readReleaseRequirements(header);
  if (releaseReq.status === 'valid' && releaseReq.requirements.length > 0) return true;
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(header);
  } catch {
    // tolerates: malformed YAML is reported by the header syntax lane and carries no valid blocker.
    return false;
  }
  const deps = DependsOnFieldSchema.safeParse(parsed);
  if (!deps.success || deps.data['depends-on'] === undefined) return false;
  const rawValues =
    typeof deps.data['depends-on'] === 'string'
      ? [deps.data['depends-on']]
      : deps.data['depends-on'];
  return rawValues.some((entry) => splitReferenceValue(entry).length > 0);
}

/**
 * `implemented` rows the task cannot back: the work has not started, or a closed `done/`
 * task records no outcome at all — no ticked item and no moved or rejected
 * line (`closedRecordHasOutcome`, the same answer `done-without-closed-boxes` reads). A role
 * that also meant "touched the text" stopped meaning anything to whoever reads a journal for
 * the state of the work, so from the declared hour a task in `inbox` or `planned` with no
 * closed plan box, or in `done` with no outcome, refuses it.
 *
 * One lawful edge case is preserved during backlog inspection (`allowBlockedPlannedReturn`):
 * a task taken into `in-progress` (appending `implemented`) that hit an external blocker
 * before closing its first plan box and moved back to `planned` with a valid machine
 * blocker (`waiting-on`, `depends-on`, or `release-requirements`). Appending a brand-new
 * `implemented` row directly in `planned` via `stamp` still refuses.
 */
export function unbackedImplementedRows(input: {
  participants: readonly { role: string; at: string }[];
  stage: BacklogStage | undefined;
  since: string | undefined;
  text: string;
  allowBlockedPlannedReturn?: boolean;
  /** The words the task body is written in, as its repository declares them. */
  vocabulary: DocumentVocabulary;
}): { index: number; at: string }[] {
  const { participants, stage, since, text, allowBlockedPlannedReturn } = input;
  if (
    since === undefined ||
    (stage !== 'inbox' && stage !== 'planned' && stage !== 'done')
  )
    return [];
  const rows = participants.flatMap((entry, index) =>
    entry.role === 'implemented' && !precedes(entry.at, since)
      ? [{ index, at: entry.at }]
      : [],
  );
  if (rows.length === 0) return [];
  const items = parseTaskBody(text, input.vocabulary).items;
  if (stage === 'done') return closedRecordHasOutcome(items) ? [] : rows;
  const worked = items.some(
    (item) =>
      item.section === 'plan' &&
      (item.state === 'done' || item.steps.some((step) => step.done)),
  );
  if (worked) return [];
  if (
    stage === 'planned' &&
    allowBlockedPlannedReturn === true &&
    hasMachineBlocker(text)
  )
    return [];
  return rows;
}

/**
 * The shape a converted one-line source leaves behind, below the threshold.
 *
 * Losing an author has two mechanisms, and a contract catches only one of
 * them. The first overwrites somebody else's entry. The second touches nothing
 * of anyone else's and so does not read as a mistake at all: a one-line source
 * cannot fill a two-fact journal. `responsible` meant "who to ask" and fused
 * the author with the executor — which is why it was removed — so a *correct*
 * conversion of that one line produces a journal that is formally complete and
 * silently states that nobody wrote the task. The loss is invisible precisely
 * because the result has the right shape: the gate is satisfied, and a reader
 * seeing a lead fills in the author by default.
 *
 * A threshold makes it worse rather than better. Every requirement here is
 * dated, and a conversion is applied to what already exists — so the converted
 * layer sits below the threshold by construction, where no requirement reaches
 * it and the report is correctly silent. Correctly silent about the one place
 * the defect lands is still silent, so this is counted and named instead:
 * never a finding, because nothing failed, and never omitted, because the
 * number is the only thing that says the conversion cost something.
 *
 * Two sessions measured their own on the day the field was removed — 6 of 31
 * journals and 15 of 18, every one of the fifteen a single lead entry — and
 * both had read the rule about not overwriting a neighbour's line as being
 * about somebody else.
 */
export function authorlessConversion(input: {
  participants: readonly { role: string; who: string; harness: string; at: string }[];
  created: string | null;
  requiredParticipantRoles:
    | readonly { roles: readonly string[]; since: string; stages?: readonly string[] }[]
    | undefined;
  stage: BacklogStage | undefined;
}): boolean {
  if (input.participants.length === 0) return false;
  if (input.participants.some((entry) => entry.role === 'authored')) return false;
  /*
   * Only what no requirement reaches. A journal above the threshold that lacks
   * an author already draws a finding, and counting it here as well would
   * report one fact twice — once as work to do and once as a note saying it is
   * not.
   */
  const reaching = (input.requiredParticipantRoles ?? []).filter(
    (requirement) =>
      requirement.roles.includes('authored') &&
      !(
        input.stage !== undefined &&
        requirement.stages !== undefined &&
        !requirement.stages.includes(input.stage)
      ),
  );
  /*
   * No requirement at all is the third answer, and it belongs in the number.
   *
   * Returning nothing here made the count conditional on the very declaration
   * a repository most likely lacks while it is converting, and an absent line
   * reads as none rather than as nobody asked — the two answers this report
   * exists to keep apart, collapsed in the one place the defect can be. The
   * phrase below every threshold is vacuously true when there is no threshold,
   * so counting is also what the name already says.
   */
  if (reaching.length === 0) return true;
  return reaching.every(
    (requirement) => input.created !== null && precedes(input.created, requirement.since),
  );
}

/**
 * A signature still written as prose, converted where the string allows it.
 *
 * The conversion is mechanical and is offered everywhere, including closed
 * records: a header is metadata about a record rather than the record, which is
 * the same reason a field nobody reads could be dropped from four hundred and
 * eighty-seven of them. What the threshold governs is whether an unconverted
 * line fails, never whether it can be converted.
 *
 * A line that cannot be split into at least a harness and a model is left
 * exactly as written and counted instead: inventing the missing half is the
 * same defect as inventing an hour.
 */
export function executorProseRepair(
  lines: string[],
  index: number,
): { lines: string[]; written: string } | null {
  const line = lines[index];
  const match =
    line === undefined ? null : /^([ \t]*)who:[ \t]*(.*?)[ \t\r]*$/.exec(line);
  const indent = match?.[1];
  const raw = match?.[2];
  if (indent === undefined || raw === undefined || raw === '') return null;
  const written =
    raw.length > 1 &&
    (raw.startsWith('"') || raw.startsWith("'")) &&
    raw.endsWith(raw[0] ?? '')
      ? raw.slice(1, -1)
      : raw;
  const split = splitExecutorProse(written);
  if (split === null) return null;
  const named = [
    `${indent}harness: ${split.harness}`,
    ...(split.model === undefined ? [] : [`${indent}model: ${split.model}`]),
    ...(split.address === undefined ? [] : [`${indent}address: ${split.address}`]),
    ...(split.title === undefined ? [] : [`${indent}title: ${split.title}`]),
  ];
  return { lines: named, written };
}

/**
 * A `ref` that repeats the address it sits beside.
 *
 * The hub used to write `ref: session:<address>` next to the prose, and once
 * the address is a field of its own the two are one fact in two spellings — the
 * defect this whole change removes, one line lower. The `session:` prefix names
 * a kind, and inside a participants entry the kind is already known by the name
 * of the field.
 *
 * Only an exact repetition is dropped. A `ref` saying anything else is somebody
 * else's fact and stays where it is.
 */
export function repeatedRefLine(lines: readonly string[], index: number): boolean {
  const line = lines[index];
  const match =
    line === undefined
      ? null
      : /^[ \t]*ref:[ \t]*"?session:([^"\s]+)"?[ \t\r]*$/.exec(line);
  const address = match?.[1];
  if (address === undefined) return false;
  for (let above = index - 1; above >= 0; above -= 1) {
    const previous = lines[above];
    if (previous === undefined || /^[ \t]*-[ \t]/.test(previous)) break;
    if (new RegExp(`^[ \t]*address:[ \t]*"?${address}"?[ \t\r]*$`).test(previous)) {
      return true;
    }
  }
  return false;
}

/**
 * Where the result of a handed-over task must be sent, or a refusal naming what is
 * missing.
 *
 * This lives beside the rule that refuses an unanswerable handover because it is the
 * same fact read for the opposite purpose: one says the document is wrong, the other
 * says what the document tells a receiver to do. A project keeping its own copy of this
 * derivation would be a second implementation of a routing decision — and routing is
 * exactly where a second implementation stops being a style question: two projects
 * disagreeing about who to answer is how a result reaches the wrong session.
 *
 * The handover entry wins over the author, because a task written by one session and
 * handed over by another is answered to whoever handed it. A `title` is refused rather
 * than used: it is a name to read and not a place to send, and turning one into the
 * other is the guess this whole line of work exists to remove. The address another entry
 * happens to carry is reported as a candidate and never chosen — the two can legitimately
 * differ, so picking one is a decision and not a derivation.
 */
export function replyTarget(
  participants: readonly JournalEntry[],
  handoff?: TaskHandoffReference,
):
  | { status: 'address'; role: string; address: string }
  | {
      status: 'native-handoff';
      role: 'handed-over';
      workItemId: string;
      handoffId: string;
    }
  | { status: 'refused'; reason: string; candidate?: { role: string; address: string } } {
  if (participants.length === 0)
    return { status: 'refused', reason: 'the task carries no participants journal' };
  const lastOf = (role: string): JournalEntry | undefined =>
    participants.filter((entry) => entry.role === role).at(-1);
  if (
    lastOf('handed-over') &&
    handoff &&
    TaskHandoffReferenceSchema.safeParse(handoff).success
  )
    return { status: 'native-handoff', role: 'handed-over', ...handoff };
  for (const candidate of [lastOf('handed-over'), lastOf('authored')]) {
    if (candidate === undefined) continue;
    if (candidate.address !== '')
      return { status: 'address', role: candidate.role, address: candidate.address };
    if (candidate.title !== '') {
      const withAddress = participants.find((entry) => entry.address !== '');
      return {
        status: 'refused',
        reason: `the ${candidate.role} entry names ${candidate.title} in \`title\`, which is a name and not a place to answer — ask the sender for an address rather than deriving one`,
        ...(withAddress === undefined
          ? {}
          : { candidate: { role: withAddress.role, address: withAddress.address } }),
      };
    }
  }
  return {
    status: 'refused',
    reason: 'no handed-over or authored entry carries an address',
  };
}
