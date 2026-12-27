import { fieldOf, frontmatterOf, precedes, statusOf } from './backlog-contract-corpus.ts';
import { participantsOf } from './backlog-contract-journal.ts';
import type { BacklogFinding } from './backlog-contract-schema.ts';
import { type BacklogStage, BacklogStageSchema } from './backlog-reference.ts';
import { TIMESTAMP } from './document-time.ts';
import type { RequirementBasis } from './passport-rules-schema.ts';
import { TASK_CATEGORIES } from './task-category.ts';
import { TASK_PRIORITIES } from './task-priority.ts';

/** Fields whose words are a closed vocabulary, named in the finding so the author can choose. */
const VOCABULARIES: Readonly<Record<string, readonly string[]>> = {
  category: TASK_CATEGORIES,
  priority: TASK_PRIORITIES,
};

type DatedRequirement = { field: string; since: string; basis?: RequirementBasis };

/**
 * Whether a task owes a dated requirement, and the sentence that says why.
 *
 * `created` asks it of work written from the threshold; `updated` asks it of every unclosed task
 * edited from the threshold, and a closed record — never edited again — is not asked. A task
 * without the date the basis reads falls under the requirement, because nothing places it before.
 */
function owes(
  text: string,
  requirement: DatedRequirement,
  closedRecord: boolean,
): { owed: false } | { owed: true; dated: string } {
  const basis = requirement.basis ?? 'created';
  if (basis === 'updated' && closedRecord) return { owed: false };
  const date = fieldOf(text, basis);
  if (date !== null && precedes(date, requirement.since)) return { owed: false };
  return {
    owed: true,
    dated:
      date === null
        ? `has no ${basis} date, and an undated task falls under every requirement because nothing places it before one`
        : `${basis} ${date}`,
  };
}

/**
 * What a document owes because of where it sits.
 *
 * Two lanes, both keyed to the stage: the lifecycle a stage implies — a closed
 * record has no open boxes, a status does not contradict its directory — and the
 * fields a repository declared it requires from a date onward. Both are refusals
 * about a task rather than about prose, and both are silent for a document that
 * is not in a backlog stage at all.
 */

export function inspectResponsibility(
  file: string,
  text: string,
  input: {
    registeredKeys: readonly string[] | undefined;
    repositoryKey: string | undefined;
    requiredFields:
      | readonly {
          field: string;
          since: string;
          basis?: RequirementBasis;
          shape?: 'timestamp';
          stages?: readonly string[];
        }[]
      | undefined;
    requiredParticipantRoles:
      | readonly { roles: readonly string[]; since: string; stages?: readonly string[] }[]
      | undefined;
    stage: BacklogStage | undefined;
    closedRecord: boolean;
  },
): BacklogFinding[] {
  const findings: BacklogFinding[] = [];
  const requester = fieldOf(text, 'requested-by');
  if (requester !== null) {
    if (input.registeredKeys !== undefined && !input.registeredKeys.includes(requester)) {
      findings.push({
        file,
        line: 1,
        token: requester,
        reason: 'unknown-repository-key',
        hint: `No repository is registered as ${requester}; a reference claims an identity a registry issues, and this one issued no such key`,
        repairable: false,
      });
    }
    if (input.repositoryKey !== undefined && requester === input.repositoryKey) {
      findings.push({
        file,
        line: 1,
        token: requester,
        reason: 'requester-is-this-repository',
        hint: `${requester} is this repository; absent already means the project raised it for itself`,
        repairable: false,
      });
    }
  }

  /*
   * Where the work is done, written only when that is not here.
   *
   * The field answers «this work is done in another repository», and inside
   * the repository it names it answers nothing: the path to the file already
   * said it. Two placements make it a fact — a draft in an outbox, addressed
   * to whoever will implement it, and a private working repository whose
   * tasks are implemented in the source it belongs to. A repository measured
   * six of the second kind and none of the first, which is why this refuses
   * the tautology rather than the field.
   */
  const implementation = fieldOf(text, 'implementation-repository');
  if (
    implementation !== null &&
    input.repositoryKey !== undefined &&
    implementation === input.repositoryKey
  ) {
    findings.push({
      file,
      line: 1,
      token: implementation,
      reason: 'implementation-repository-is-this-repository',
      hint: `${implementation} is the repository this task lives in; the field says where the work is done and is written only when that is somewhere else`,
      repairable: false,
    });
  }

  const participants = participantsOf(frontmatterOf(text));
  const created = fieldOf(text, 'created');
  const outsideStage = (stages: readonly string[] | undefined) =>
    stages !== undefined && input.stage !== undefined && !stages.includes(input.stage);
  /* A field can stand in two requirements, its presence and its shape; its absence is one finding. */
  const absent = new Set<string>();
  for (const requirement of input.requiredFields ?? []) {
    if (absent.has(requirement.field) || outsideStage(requirement.stages)) continue;
    const due = owes(text, requirement, input.closedRecord);
    if (!due.owed) continue;
    const present =
      requirement.field === 'participants'
        ? participants.length > 0
        : fieldOf(text, requirement.field) !== null;
    if (present) continue;
    absent.add(requirement.field);
    const words = VOCABULARIES[requirement.field];
    findings.push({
      file,
      line: 1,
      token: requirement.field,
      reason: 'missing-required-field',
      hint: `${requirement.field} is required of tasks by ${requirement.basis ?? 'created'} from ${requirement.since}; this task ${due.dated}${
        words === undefined
          ? ''
          : `. Choose one of ${words.join(', ')}: the choice is the author's, and --write does not make it`
      }`,
      repairable: false,
    });
  }
  /*
   * A value that satisfies presence and says nothing. `created: 2026-09-02`
   * carries a name and a day, passes a presence check, and cannot separate
   * three sessions of that day — which is the whole reason the hour is
   * required. Checked apart from presence because the two answers differ: the
   * field is there, and it is not an answer.
   */
  for (const requirement of input.requiredFields ?? []) {
    if (requirement.shape !== 'timestamp') continue;
    if (outsideStage(requirement.stages)) continue;
    if (!owes(text, requirement, input.closedRecord).owed) continue;
    /*
     * The log's own moments. `at` is the only time that says WHEN a
     * participant took the work, and a bare date there fails to separate two
     * sessions of one day exactly as it does at the top level — the shape
     * reached the fields and stopped at the entries, where it is needed more.
     */
    if (requirement.field === 'participants') {
      for (const entry of participants) {
        if (entry.at === '' || TIMESTAMP.test(entry.at)) continue;
        findings.push({
          file,
          line: 1,
          token: 'participants.at',
          reason: 'required-field-is-not-a-timestamp',
          hint: `a participant entry is dated ${entry.at}; from ${requirement.since} every \`at\` must carry the day, the hour and the zone, because a date cannot separate two sessions of one day`,
          repairable: false,
        });
      }
      continue;
    }
    const value = fieldOf(text, requirement.field);
    if (value === null || TIMESTAMP.test(value)) continue;
    findings.push({
      file,
      line: 1,
      token: requirement.field,
      reason: 'required-field-is-not-a-timestamp',
      hint: `${requirement.field} is ${value}; from ${requirement.since} it must carry the day, the hour and the zone, because a date cannot separate two sessions of one day`,
      repairable: false,
    });
  }
  for (const requirement of input.requiredParticipantRoles ?? []) {
    if (input.stage !== undefined && requirement.stages !== undefined) {
      if (!requirement.stages.includes(input.stage)) continue;
    }
    if (created !== null && precedes(created, requirement.since)) continue;
    if (participants.some((entry) => requirement.roles.includes(entry.role))) continue;
    findings.push({
      file,
      line: 1,
      token: requirement.roles.join('|'),
      reason: 'missing-required-participant-role',
      hint: `the participants log carries ${
        participants.length === 0
          ? 'no entry'
          : `[${participants.map((entry) => entry.role).join(', ')}]`
      }; from ${requirement.since} it must carry ${requirement.roles.join(' or ')}${
        requirement.stages ? ` in ${requirement.stages.join(', ')}` : ''
      }`,
      repairable: false,
    });
  }
  return findings;
}

/**
 * A task states its stage twice — in the directory it sits in and in its
 * `status:` field — and two statements of one fact that are free to disagree
 * eventually do. The redundancy is kept deliberately, as a checksum: the
 * disagreement is what a half-finished move looks like from the outside.
 */
export function inspectLifecycle(
  file: string,
  text: string,
  stage: BacklogStage,
): BacklogFinding[] {
  const status = statusOf(text);
  if (
    status !== null &&
    BacklogStageSchema.safeParse(status).success &&
    status === stage
  ) {
    return [];
  }
  return [
    {
      file,
      line: 1,
      token: status ?? '',
      reason: 'status-contradicts-directory',
      hint: `The directory says ${stage}; status says ${status ?? 'nothing'}`,
      repairable: false,
    },
  ];
}
