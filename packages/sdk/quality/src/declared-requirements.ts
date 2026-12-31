import {
  dayBefore,
  namedFields,
  namedRoles,
  namedSections,
  namedShape,
} from './declared-requirements-shapes.ts';
import { readPassport } from './passport.ts';
import type { Passport } from './passport-schema.ts';
import {
  SUITE_TASK_REQUIREMENTS,
  type SuiteTaskRequirement,
} from './task-header-fields.ts';

const OPEN_STAGES = ['inbox', 'planned', 'in-progress', 'icebox'] as const;

/**
 * Pick a stage where a presence requirement is exercised on its own. A requirement by `updated`
 * cannot show its silent day-before on a stage where a sibling rule for the same field demands
 * presence by `created` (e.g. `created` in `SUITE_TASK_REQUIREMENTS`).
 */
function stageForField(
  requirement: Pick<SuiteTaskRequirement, 'field' | 'basis' | 'stages'>,
  allFields: readonly Pick<SuiteTaskRequirement, 'field' | 'basis' | 'stages'>[],
): string {
  const allowed = requirement.stages ?? OPEN_STAGES;
  if (requirement.basis !== 'updated') return allowed[0] ?? 'inbox';
  const siblingByCreated = allFields.filter(
    (other) =>
      other !== requirement &&
      other.field === requirement.field &&
      (other.basis ?? 'created') === 'created',
  );
  const isolated = allowed.find(
    (stage) =>
      !siblingByCreated.some(
        (other) => other.stages === undefined || other.stages.includes(stage),
      ),
  );
  return isolated ?? allowed[0] ?? 'inbox';
}

/**
 * Whether the requirements a repository declares actually stop a task.
 *
 * A backlog report finding nothing is a one-sided reading. A checker that lost
 * its declaration, or a threshold that silently reached past every real task,
 * finds nothing too, and the green is identical — zero findings means
 * something only once you know what a finding looks like. This asks the other
 * half, and it asks it of the declaration rather than of the backlog, which is
 * why it belongs here rather than in every consumer: three copies of one
 * assertion drift apart quietly, and this exact test existed as a private copy
 * in a consuming repository before it was moved.
 *
 * Each declared field gets two synthetic roots differing in ONE date: the day
 * the requirement began, which must be named, and the day before, which must
 * stay silent. The date is the one the requirement reads — `created`, or for a
 * requirement by `updated` a task created the day before and edited on the
 * boundary, which proves the edit and not the creation is what places it. The silent half is the load-bearing half —
 * it is what separates a working threshold from a checker that never checks.
 * Neither touches the real backlog.
 */

export type DeclaredRequirementOutcome = {
  readonly field: string;
  readonly since: string;
  /** What the report named for a task on the boundary day withholding this field. */
  readonly named: readonly string[];
  /** What it named for the same task dated one day earlier. */
  readonly namedTheDayBefore: readonly string[];
  /** Absent when the requirement behaved; otherwise what went wrong. */
  readonly failure: string | null;
  /** True when the case could not be examined at all, which is not a verdict. */
  readonly unexamined: boolean;
};

export type DeclaredRequirementReport = {
  /*
   * What was examined, not everything the repository declares. This used to be
   * the whole document, returned from public API — so a consumer serialising the
   * report into a receipt wrote out a client key, a beneficiary and an invoice
   * that have nothing to do with whether a requirement bites. The report carries
   * the same allowlist the fixture copy does.
   */
  readonly declaration: ReturnType<typeof portableDeclaration> | null;
  readonly outcomes: readonly DeclaredRequirementOutcome[];
  /** True when a declaration exists and every requirement in it bites. */
  readonly loadBearing: boolean;
};

/**
 * What went wrong with one requirement, or nothing.
 *
 * Separated from the fixtures so all four of its answers can be exercised. Two
 * of them cannot be reached through the fixtures while the checker is correct
 * — a threshold that reaches past its own day is precisely the regression this
 * guard exists to catch — and a branch that has never been called is a branch
 * nobody has checked.
 */
export function requirementFailure(input: {
  field: string;
  day: string;
  dayBefore: string;
  boundary: { named: readonly string[]; tasks: number };
  earlier: { named: readonly string[]; tasks: number };
}): { unexamined: boolean; message: string } | null {
  /*
   * The denominator first, and it is its own outcome rather than a failure.
   * A scan that saw no task reports the same empty findings as a scan that saw
   * a clean one, so without this the silent half proves nothing — but calling
   * that "the requirement does not hold" is the two-outcome reading this
   * package refuses everywhere else. A consumer met a headline saying four of
   * four requirements did not hold above a detail saying neither half proved
   * anything: the detail was honest and the headline was not.
   */
  if (input.boundary.tasks !== 1 || input.earlier.tasks !== 1) {
    return {
      unexamined: true,
      message: `the fixture was not read as a task (${input.boundary.tasks} and ${input.earlier.tasks} seen), so neither half of this case proves anything`,
    };
  }
  if (input.boundary.named.join(',') !== input.field) {
    return {
      unexamined: false,
      message: `a task dated ${input.day} withholding ${input.field} was answered with [${input.boundary.named.join(', ')}], so the requirement does not name what it is about`,
    };
  }
  if (input.earlier.named.length > 0) {
    return {
      unexamined: false,
      message: `a task dated ${input.dayBefore} was answered with [${input.earlier.named.join(', ')}], so the threshold reaches past the day it declares`,
    };
  }
  return null;
}

/**
 * The copy the synthetic root gets: named, not stripped.
 *
 * The synthetic root inherits the requirements and not the paths. A repository's
 * `backlogRoots` and `documentationRoots` describe ITS tree — one consumer keeps
 * its backlogs under ten project directories — and copying them into a temporary
 * root sends the checker looking where the fixture is not. Every case then
 * reported that it could not be examined, on a repository whose real contract
 * works.
 *
 * It names what to carry rather than what to drop, and that is the half that
 * matters now. A denylist carries every field its author did not think of, and
 * this document grew fields its author could not have thought of: a client, a
 * beneficiary, what proves the money. Those would have travelled into a
 * temporary file by default, because nobody remembered to add them to a list of
 * exclusions. An allowlist carries the two things the requirement checker reads
 * and cannot leak the next field somebody adds.
 */
export function portableDeclaration(declaration: Passport | null): {
  schemaVersion: 1;
  identity: { repositoryId: string };
  rules: {
    requiredFields?: NonNullable<Passport['rules']>['requiredFields'];
    requiredParticipantRoles?: NonNullable<Passport['rules']>['requiredParticipantRoles'];
    requiredSections?: NonNullable<Passport['rules']>['requiredSections'];
    vocabulary?: NonNullable<Passport['rules']>['vocabulary'];
  };
} {
  const rules = declaration?.rules;
  return {
    schemaVersion: 1,
    identity: { repositoryId: declaration?.identity.repositoryId ?? 'fixture' },
    rules: {
      ...(rules?.requiredFields ? { requiredFields: rules.requiredFields } : {}),
      ...(rules?.requiredParticipantRoles
        ? { requiredParticipantRoles: rules.requiredParticipantRoles }
        : {}),
      ...(rules?.requiredSections
        ? { requiredSections: rules.requiredSections, vocabulary: rules.vocabulary }
        : {}),
    },
  };
}

export async function inspectDeclaredRequirements(
  root: string,
): Promise<DeclaredRequirementReport> {
  const declaration = await readPassport(root);
  const declaredFields = declaration?.rules?.requiredFields ?? [];
  const declaredRoles = declaration?.rules?.requiredParticipantRoles ?? [];
  const declaredSections = declaration?.rules?.requiredSections ?? [];
  /*
   * A canonical passport adds only what goes beyond the suite — `backlog --write` removes copies
   * of `SUITE_TASK_REQUIREMENTS`. When a repository declares a passport with no extra rules, the
   * suite's own task requirements are what bind its backlog, so examine them instead of reporting
   * that nothing is required.
   */
  const fields =
    declaration !== null &&
    declaredFields.length === 0 &&
    declaredRoles.length === 0 &&
    declaredSections.length === 0
      ? SUITE_TASK_REQUIREMENTS
      : declaredFields;
  const portable = portableDeclaration(declaration);
  const examined = declaration === null ? null : portable;
  /*
   * A requirement the lane cannot exercise must not be quietly absent from its
   * verdict: that is the same green-over-an-empty-scan this file refuses, one
   * level up. Role requirements are examined the same way as fields — one
   * fixture that must be named, one that must stay silent.
   */
  const declarationText = JSON.stringify(portable);
  const outcomes: DeclaredRequirementOutcome[] = [];
  for (const requirement of fields) {
    const day = requirement.since.slice(0, 10);
    /*
     * A shape requirement is examined by shape. Withholding the field cannot
     * exercise it — the fixture always writes `created`, and the finding it
     * draws is a different one — so the pair becomes a bare date, which must
     * be named, against a full moment, which must be silent. The lane found
     * this by refusing to claim a requirement held when it could not prove it.
     */
    if (requirement.shape === 'timestamp') {
      const stage = requirement.stages?.[0] ?? 'inbox';
      const bare = await namedShape({
        declarationText,
        day,
        field: requirement.field,
        value: day,
        stage,
        fields,
      });
      const full = await namedShape({
        declarationText,
        day,
        field: requirement.field,
        value: `${day} 12:00 +00:00`,
        stage,
        fields,
      });
      const failure =
        bare.tasks !== 1 || full.tasks !== 1
          ? {
              unexamined: true,
              message: `the fixture was not read as a task (${bare.tasks} and ${full.tasks} seen), so neither half of this case proves anything`,
            }
          : !bare.named.includes(requirement.field)
            ? {
                unexamined: false,
                message: `a task whose ${requirement.field} is a bare date was answered with [${bare.named.join(', ')}], so the shape is not required`,
              }
            : full.named.includes(requirement.field)
              ? {
                  unexamined: false,
                  message: `a task whose ${requirement.field} carries day, hour and zone was still answered, so the requirement is not satisfied by what it asks for`,
                }
              : null;
      outcomes.push({
        field: requirement.field,
        since: requirement.since,
        named: bare.named,
        namedTheDayBefore: full.named,
        failure: failure?.message ?? null,
        unexamined: failure?.unexamined ?? false,
      });
      continue;
    }
    const before = dayBefore(requirement.since);
    const byUpdate = requirement.basis === 'updated';
    const stage = stageForField(requirement, fields);
    const boundary = await namedFields({
      declarationText,
      created: byUpdate ? before : day,
      updated: day,
      omit: requirement.field,
      fields,
      stage,
    });
    const earlier = await namedFields({
      declarationText,
      created: before,
      updated: before,
      omit: requirement.field,
      fields,
      stage,
    });
    const outcome = requirementFailure({
      field: requirement.field,
      day,
      dayBefore: dayBefore(requirement.since),
      boundary,
      earlier,
    });
    outcomes.push({
      field: requirement.field,
      since: requirement.since,
      named: boundary.named,
      namedTheDayBefore: earlier.named,
      failure: outcome?.message ?? null,
      unexamined: outcome?.unexamined ?? false,
    });
  }
  for (const requirement of declaredRoles) {
    const stage = requirement.stages?.[0] ?? 'inbox';
    const day = requirement.since.slice(0, 10);
    const token = requirement.roles.join('|');
    const named = await namedRoles({
      declarationText,
      created: day,
      stage,
      carry: [],
      token,
    });
    const silent = await namedRoles({
      declarationText,
      created: day,
      stage,
      carry: [requirement.roles[0] ?? ''],
      token,
    });
    const label = requirement.roles.join(' or ');
    const failure =
      named.tasks !== 1 || silent.tasks !== 1
        ? {
            unexamined: true,
            message: `the fixture was not read as a task (${named.tasks} and ${silent.tasks} seen), so neither half of this case proves anything`,
          }
        : named.count === 0
          ? {
              unexamined: false,
              message: `a ${stage} task carrying no role was answered with nothing, so the requirement does not bite`,
            }
          : silent.count > 0
            ? {
                unexamined: false,
                message: `a ${stage} task carrying ${requirement.roles[0]} was still answered, so the requirement is not satisfied by what it asks for`,
              }
            : null;
    outcomes.push({
      field: `participants[${label}]`,
      since: requirement.since,
      named: named.count > 0 ? [label] : [],
      namedTheDayBefore: [],
      failure: failure?.message ?? null,
      unexamined: failure?.unexamined ?? false,
    });
  }
  for (const { section, since, stages } of declaredSections) {
    const seen = (day: string) =>
      namedSections({ declarationText, day, stage: stages?.[0] ?? 'inbox', section });
    const boundary = await seen(since.slice(0, 10));
    const earlier = await seen(dayBefore(since));
    const outcome = requirementFailure({
      field: section,
      day: since.slice(0, 10),
      dayBefore: dayBefore(since),
      boundary,
      earlier,
    });
    outcomes.push({
      field: `section ${section}`,
      since,
      named: boundary.named,
      namedTheDayBefore: earlier.named,
      failure: outcome?.message ?? null,
      unexamined: outcome?.unexamined ?? false,
    });
  }
  return {
    declaration: examined,
    outcomes,
    loadBearing:
      outcomes.length > 0 && outcomes.every((outcome) => outcome.failure === null),
  };
}

export function describeDeclaredRequirements(report: DeclaredRequirementReport): string {
  if (report.declaration === null) {
    return '⚠️ backlog declaration: this repository declares no contract; suite task-classification defaults still apply';
  }
  if (report.outcomes.length === 0) {
    return '⚠️ backlog declaration: the contract declares no required field; suite task-classification defaults still apply';
  }
  /*
   * Three outcomes, not two. "Could not be examined" is not "does not hold",
   * and printing them as one headline made a repository whose contract works
   * read that four of four requirements had failed.
   */
  const unexamined = report.outcomes.filter((outcome) => outcome.unexamined);
  const failures = report.outcomes.filter(
    (outcome) => outcome.failure !== null && !outcome.unexamined,
  );
  if (unexamined.length > 0) {
    return [
      `⚠️ backlog declaration: ${unexamined.length} of ${report.outcomes.length} declared requirement(s) could not be examined, so this says nothing about them`,
      ...unexamined.map((outcome) => `  ? ${outcome.field}: ${outcome.failure}`),
      ...failures.map((outcome) => `  ✗ ${outcome.field}: ${outcome.failure}`),
    ].join('\n');
  }
  if (failures.length === 0) {
    const phrases = [
      ...new Set(
        report.outcomes.map(
          (outcome) =>
            `${outcome.field} bites from ${outcome.since} and not the day before`,
        ),
      ),
    ];
    return `✅ backlog declaration: ${phrases.join(', ')}`;
  }
  return [
    `❌ backlog declaration: ${failures.length} of ${report.outcomes.length} declared requirement(s) do not hold`,
    ...failures.map((outcome) => `  ✗ ${outcome.field}: ${outcome.failure}`),
  ].join('\n');
}
