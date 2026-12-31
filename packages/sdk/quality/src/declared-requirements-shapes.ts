import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectBacklogContract } from './backlog-contract.ts';
import {
  declaredVocabulary,
  type TaskSectionKey,
  writtenLabel,
} from './document-vocabulary.ts';
import { readPassport } from './passport.ts';
import { PASSPORT_FILE } from './passport-schema.ts';

const WHO = 'fixture runner';

/**
 * The form that satisfies a field, by the same rule that decides it is present.
 *
 * `participants` is a log of entries, so `participants: present` reads as
 * absent — a scalar is not universally enough, and a fixture built that way
 * reports two fields missing where one was withheld, which looks like a working
 * gate and is a fixture bug. This must move whenever the presence rule moves;
 * the pair of cases below is what catches it if it does not, because a form the
 * checker does not accept makes the boundary case name more than one field.
 */
function satisfied(field: string): string[] {
  return field === 'participants'
    ? ['participants:', '  - role: authored', `    who: ${WHO}`]
    : [`${field}: ${WHO}`];
}

/** What every open task says of itself, in a fixture whose subject is another field. */
function statement(description: string): [string, string[]][] {
  return [
    ['title', ['title: fixture']],
    ['description', [`description: ${description}`]],
  ];
}

export function dayBefore(since: string): string {
  const at = new Date(`${since.slice(0, 10)}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() - 1);
  return at.toISOString().slice(0, 10);
}

/**
 * A task carrying every declared field except one.
 *
 * Withholding a single field at a time is what makes the finding attributable:
 * a fixture missing all of them would be named by whichever requirement fired
 * first, and the other requirements would never be examined at all.
 */
function fixture(
  created: string,
  updated: string,
  omit: string | null,
  fields: readonly { field: string }[],
  stage: string,
): string {
  /*
   * What the suite requires of every task is always there: a passport cannot declare it again, and
   * its absence would answer beside the requirement under test. Whatever else the header writes can
   * be withheld, or a repository that requires it would be told that its rule does not hold.
   */
  const header = new Map<string, string[]>([
    ...statement('one declared field withheld'),
    ['status', [`status: ${stage}`]],
    ['created', [`created: ${created}`]],
    ['updated', [`updated: ${updated}`]],
    ['participants', satisfied('participants')],
    ['category', ['category: improvement']],
    ['priority', ['priority: normal']],
  ]);
  if (stage === 'done') header.set('completed', [`completed: ${updated}`]);
  for (const { field } of fields)
    if (!header.has(field)) header.set(field, satisfied(field));
  if (omit !== null) header.delete(omit);
  return ['---', ...[...header.values()].flat(), '---', '', 'fixture', ''].join('\n');
}

export async function namedFields(input: {
  declarationText: string;
  created: string;
  /** The last edit; a requirement by `updated` is placed by it, one by `created` ignores it. */
  updated: string;
  omit: string | null;
  fields: readonly { field: string }[];
  stage?: string;
}): Promise<{ named: string[]; tasks: number }> {
  const stage = input.stage ?? 'inbox';
  const root = await mkdtemp(path.join(tmpdir(), 'declared-requirements-'));
  try {
    await writeFile(path.join(root, PASSPORT_FILE), input.declarationText);
    await mkdir(path.join(root, `docs/backlog/${stage}`), { recursive: true });
    await writeFile(
      path.join(root, `docs/backlog/${stage}/${input.created}-fixture.md`),
      fixture(input.created, input.updated, input.omit, input.fields, stage),
    );
    const report = await inspectBacklogContract({ root });
    return {
      named: report.findings
        .filter((finding) => finding.reason === 'missing-required-field')
        .map((finding) => finding.token),
      tasks: report.tasks.size,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Whether a task of that day with no section at all is asked for this one. Created and edited the same
 * day, so either basis places it. Only the section under test is named: the others lack too.
 */
export async function namedSections(input: {
  declarationText: string;
  day: string;
  stage: string;
  section: TaskSectionKey;
}): Promise<{ named: string[]; tasks: number }> {
  const { day, stage, section } = input;
  const root = await mkdtemp(path.join(tmpdir(), 'declared-requirements-'));
  try {
    await writeFile(path.join(root, PASSPORT_FILE), input.declarationText);
    await mkdir(path.join(root, `docs/backlog/${stage}`), { recursive: true });
    await writeFile(
      path.join(root, `docs/backlog/${stage}/${day}-fixture.md`),
      fixture(day, day, null, [], stage),
    );
    const passport = await readPassport(root);
    const vocabulary = declaredVocabulary(passport?.rules?.vocabulary);
    const heading =
      vocabulary === null ? null : `## ${writtenLabel(vocabulary, section)}`;
    const report = await inspectBacklogContract({ root });
    return {
      named: report.findings.some(
        ({ reason, token }) => reason === 'missing-required-section' && token === heading,
      )
        ? [section]
        : [],
      tasks: report.tasks.size,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * How many role findings a fixture in one stage draws, carrying the roles given.
 *
 * The pair is the one the field cases already use: a task without the role must
 * be named, and the same task carrying it must be silent. Only the second
 * proves the requirement is satisfied by what it asks for.
 */
export async function namedRoles(input: {
  declarationText: string;
  created: string;
  stage: string;
  carry: readonly string[];
  /*
   * Only this requirement's own answer is counted. A fixture built for one
   * role requirement necessarily fails the others that reach its stage, and
   * counting those made the silent half look answered — the case reported
   * itself broken while behaving correctly.
   */
  token: string;
}): Promise<{ count: number; tasks: number }> {
  const root = await mkdtemp(path.join(tmpdir(), 'declared-requirements-'));
  try {
    await writeFile(path.join(root, PASSPORT_FILE), input.declarationText);
    await mkdir(path.join(root, `docs/backlog/${input.stage}`), { recursive: true });
    await writeFile(
      path.join(root, `docs/backlog/${input.stage}/${input.created}-fixture.md`),
      [
        '---',
        ...statement('a log carries only the roles under test').flatMap(
          ([, lines]) => lines,
        ),
        `status: ${input.stage}`,
        `created: ${input.created}`,
        `updated: ${input.created}`,
        ...(input.carry.length === 0
          ? []
          : [
              'participants:',
              ...input.carry.flatMap((role) => [`  - role: ${role}`, `    who: ${WHO}`]),
            ]),
        '---',
        '',
        'fixture',
        '',
      ].join('\n'),
    );
    const report = await inspectBacklogContract({ root });
    return {
      count: [...report.findings, ...report.unsettleable].filter(
        (finding) =>
          finding.reason === 'missing-required-participant-role' &&
          finding.token === input.token,
      ).length,
      tasks: report.tasks.size,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Which fields a fixture draws a shape complaint about, given one value.
 *
 * The pair is a bare date against a full moment, written into the field under
 * test and nowhere else. Two things decide whether that proves anything, and
 * both were wrong for every field except `created` and `updated`.
 *
 * The value has to reach the field being examined. Writing it into `created`
 * while satisfying every other declared field with a placeholder exercises the
 * shape of `created`, whichever requirement is nominally under test.
 *
 * And the fixture has to sit in a stage that reads the field. `completed` is
 * read on a closed record, so a fixture in `inbox` was never asked about it —
 * and the lane then reported that the repository does not require the shape.
 * That sentence is about the repository, it was untrue of the repository that
 * received it, and it is the failure this package refuses everywhere else: a
 * control that fell over for an unrelated reason is indistinguishable from one
 * that fired. The stage comes from the requirement, exactly as the role lane
 * has always taken it.
 *
 * Neighbouring declared fields are satisfied at their own declared shape rather
 * than with one placeholder, so their findings cannot crowd out the one this
 * case is reading. Fields are collected by name before they are written,
 * because a header that states one key twice answers with the last of them and
 * hides the other in plain sight.
 */
export async function namedShape(input: {
  declarationText: string;
  day: string;
  field: string;
  value: string;
  stage: string;
  fields: readonly { field: string; shape?: string }[];
}): Promise<{ named: string[]; tasks: number }> {
  const root = await mkdtemp(path.join(tmpdir(), 'declared-requirements-'));
  try {
    await writeFile(path.join(root, PASSPORT_FILE), input.declarationText);
    await mkdir(path.join(root, `docs/backlog/${input.stage}`), { recursive: true });
    const moment = `${input.day} 12:00 +00:00`;
    /* `participants` carries its moment per entry, so its probe is a log. */
    const written = (field: string, value: string): string[] =>
      field === 'participants'
        ? ['participants:', '  - role: authored', `    who: ${WHO}`, `    at: ${value}`]
        : [`${field}: ${value}`];
    const body = new Map<string, string[]>([
      ...statement('one field is written at the precision under test'),
      ['status', [`status: ${input.stage}`]],
      ['created', [`created: ${moment}`]],
      ['updated', [`updated: ${moment}`]],
    ]);
    /* A closed record states when it closed, or its stage refuses it for that. */
    if (input.stage === 'done') body.set('completed', [`completed: ${moment}`]);
    for (const { field, shape } of input.fields) {
      if (body.has(field)) continue;
      body.set(field, shape === 'timestamp' ? written(field, moment) : satisfied(field));
    }
    body.set(input.field, written(input.field, input.value));
    await writeFile(
      path.join(root, `docs/backlog/${input.stage}/${input.day}-fixture.md`),
      ['---', ...[...body.values()].flat(), '---', '', 'fixture', ''].join('\n'),
    );
    const report = await inspectBacklogContract({ root });
    return {
      named: report.findings
        .filter((finding) => finding.reason === 'required-field-is-not-a-timestamp')
        /* A journal answers for the moment of an entry, `participants.at`. */
        .map((finding) => finding.token.replace(/\.at$/, '')),
      tasks: report.tasks.size,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
