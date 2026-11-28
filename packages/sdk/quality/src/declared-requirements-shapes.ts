import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectBacklogContract } from './backlog-contract.ts';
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
): string {
  /*
   * The header is withheld from too, and that is the half this used to miss.
   *
   * A fixture that always wrote `title`, `description`, `type`, `status`,
   * `created` and `updated` could not withhold any of them, so a repository
   * declaring one of those as required got `[]` back and was told its rule does
   * not hold — when the truth was that this lane never tested it. Reported by a
   * consumer on 0.86.0: three of four declared requirements read as broken, and
   * all three were fields this header wrote unconditionally.
   *
   * The filename dates the boundary fixture when `created` itself is the field
   * under test. Its control carries the day before in frontmatter, because that
   * is the evidence that the threshold does not reach backwards.
   */
  const header: Record<string, string> = {
    title: 'title: fixture',
    description: 'description: one declared field withheld',
    type: 'type: task',
    status: 'status: inbox',
    updated: `updated: ${updated}`,
    category: 'category: improvement',
    priority: 'priority: normal',
  };
  const lines = ['---'];
  if (omit !== 'created') lines.push(`created: ${created}`);
  for (const [field, line] of Object.entries(header)) {
    if (field === omit) continue;
    lines.push(line);
  }
  for (const { field } of fields) {
    if (field === omit || field in header || field === 'created') continue;
    lines.push(...satisfied(field));
  }
  lines.push('---', '', 'fixture', '');
  return lines.join('\n');
}

export async function namedFields(input: {
  declarationText: string;
  created: string;
  /** The last edit; a requirement by `updated` is placed by it, one by `created` ignores it. */
  updated: string;
  omit: string | null;
  fields: readonly { field: string }[];
}): Promise<{ named: string[]; tasks: number }> {
  const root = await mkdtemp(path.join(tmpdir(), 'declared-requirements-'));
  try {
    await writeFile(path.join(root, PASSPORT_FILE), input.declarationText);
    await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
    await writeFile(
      path.join(root, `docs/backlog/inbox/${input.created}-fixture.md`),
      fixture(input.created, input.updated, input.omit, input.fields),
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
        'title: fixture',
        'description: a log carrying only the roles under test',
        'type: task',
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
      ['title', ['title: fixture']],
      ['description', ['description: one field written at the precision under test']],
      ['type', ['type: task']],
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
        .map((finding) => finding.token),
      tasks: report.tasks.size,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
