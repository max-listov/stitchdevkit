import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type DeclaredRequirementReport,
  describeDeclaredRequirements,
  inspectDeclaredRequirements,
  portableDeclaration,
  requirementFailure,
} from '../src/declared-requirements.ts';
import type { Passport } from '../src/passport-schema.ts';

const tempRoot = temporaryRoots();

async function repository(declaration: Record<string, unknown> | null): Promise<string> {
  const root = await tempRoot('declared-requirement-');
  await mkdir(path.join(root, 'docs/backlog/inbox'), { recursive: true });
  if (declaration !== null) {
    /*
     * The fixtures name backlog rules because that is what they exercise; the
     * document those live in states a whole repository, so the helper puts them
     * in their section and supplies the identity every declaration carries.
     */
    const layoutKeys = ['documentationRoots', 'backlogRoots', 'surfaces'];
    const fields = declaration;
    const layout = Object.fromEntries(
      Object.entries(fields)
        .filter(([key]) => layoutKeys.includes(key))
        .map(([key, value]) => [
          key,
          key === 'backlogRoots' && JSON.stringify(value) === '["docs/backlog"]'
            ? { values: value, reason: 'the fixture intentionally pins this default' }
            : value,
        ]),
    );
    const rules = Object.fromEntries(
      Object.entries(fields).filter(([key]) => !layoutKeys.includes(key)),
    );
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/fixture' },
        ...(Object.keys(layout).length > 0 ? { layout } : {}),
        ...(Object.keys(rules).length > 0 ? { rules } : {}),
      }),
    );
  }
  return root;
}

/*
 * A backlog report finding nothing is a one-sided reading: a checker that lost
 * its declaration finds nothing too, and the green is identical. This lane
 * asks the other half — of the declaration rather than of the backlog.
 */
describe('a declared requirement is load-bearing', () => {
  test('a requirement that bites on its day and not before is reported holding', async () => {
    const root = await repository({
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.loadBearing).toBe(true);
    expect(report.outcomes).toEqual([
      {
        field: 'owner',
        since: '2026-09-01',
        named: ['owner'],
        namedTheDayBefore: [],
        failure: null,
        unexamined: false,
      },
    ]);
    expect(describeDeclaredRequirements(report)).toContain(
      'owner bites from 2026-09-01 and not the day before',
    );
  });

  /*
   * Two requirements, and the fixture withholds one at a time — a fixture
   * missing both would be named by whichever fired first, and the second
   * requirement would never be examined.
   */
  test('each declared field is examined on its own', async () => {
    /*
     * One `since` for both, deliberately. With different days the earlier
     * fixture falls outside the other requirement and the satisfying form is
     * never exercised — a scalar `participants` would then pass unnoticed,
     * which is the fixture bug this case exists to prevent.
     */
    const root = await repository({
      requiredFields: [
        { field: 'owner', since: '2026-09-01' },
        { field: 'implementation-repository', since: '2026-09-01' },
      ],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.loadBearing).toBe(true);
    expect(report.outcomes.map((outcome) => outcome.named)).toEqual([
      ['owner'],
      ['implementation-repository'],
    ]);
  });

  /*
   * A repository's roots describe ITS tree, not a synthetic one. One consumer
   * keeps its backlogs under `data/docs/backlog` and ten project directories;
   * copying those paths into the temporary root sent the checker looking where
   * the fixture is not, and every case reported that it could not be examined
   * — on a repository whose real contract works.
   */
  test('a repository with its own roots is still examined', async () => {
    const root = await repository({
      backlogRoots: ['data/docs/backlog', 'data/projects/one/docs/backlog'],
      documentationRoots: ['data/docs'],
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.outcomes.map((outcome) => outcome.unexamined)).toEqual([false]);
    expect(report.loadBearing).toBe(true);
  });

  /*
   * A shape requirement cannot be exercised by withholding the field: the
   * fixture always writes `created`, and an absent field draws a different
   * finding than a present one that says nothing. The lane found this on a
   * real declaration by refusing to claim the requirement held.
   */
  test('a declared shape is examined by shape, not by absence', async () => {
    const root = await repository({
      requiredFields: [
        { field: 'participants', since: '2026-09-01', shape: 'timestamp' },
      ],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.outcomes.map((outcome) => outcome.failure)).toEqual([null]);
    expect(report.outcomes[0]?.named).toEqual(['participants']);
    expect(report.outcomes[0]?.namedTheDayBefore).toEqual([]);
    expect(report.loadBearing).toBe(true);
  });

  /*
   * A field only a closed record carries is read only in the closed stage, and
   * this probe built every fixture in `inbox`. So `completed` was never read,
   * never named, and the lane announced that the repository's shape rule did
   * not hold — about a repository whose own tasks all satisfy it. It is the
   * failure this package refuses everywhere else, one level up: a control that
   * fell over for an unrelated reason is indistinguishable from one that fired,
   * and the sentence it prints is about the repository rather than about the
   * probe. The stage comes from the requirement, exactly as the role lane has
   * always taken it.
   */
  test('a field read only in a closed record is probed where it is read', async () => {
    const root = await repository({
      requiredFields: [
        { field: 'participants', since: '2026-09-01', shape: 'timestamp' },
        {
          field: 'completed',
          since: '2026-09-01',
          shape: 'timestamp',
          stages: ['done'],
        },
      ],
    });
    const report = await inspectDeclaredRequirements(root);
    const completed = report.outcomes.find((outcome) => outcome.field === 'completed');
    expect(completed?.failure).toBe(null);
    expect(completed?.named).toContain('completed');
    expect(completed?.namedTheDayBefore).not.toContain('completed');
    expect(report.loadBearing).toBe(true);
  });

  /*
   * A requirement the lane cannot exercise must not be quietly absent from its
   * verdict — that is the same green-over-an-empty-scan one level up. Role
   * requirements get the same two-sided pair as fields.
   */
  test('a declared role requirement is examined, not skipped', async () => {
    const root = await repository({
      requiredParticipantRoles: [
        { roles: ['authored'], since: '2026-09-01' },
        { roles: ['implemented', 'led'], since: '2026-09-01', stages: ['done'] },
      ],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.outcomes.map((outcome) => outcome.field)).toEqual([
      'participants[authored]',
      'participants[implemented or led]',
    ]);
    expect(report.outcomes.every((outcome) => outcome.failure === null)).toBe(true);
    expect(report.loadBearing).toBe(true);
    expect(describeDeclaredRequirements(report)).toContain(
      'participants[authored] bites',
    );
  });

  /*
   * The two states a green backlog report cannot tell apart, named here
   * instead: nothing declared, and nothing required.
   */
  test('a repository with no declaration is told so rather than called green', async () => {
    const report = await inspectDeclaredRequirements(await repository(null));
    expect(report.loadBearing).toBe(false);
    expect(describeDeclaredRequirements(report)).toContain('declares no contract');
  });

  test('a canonical declaration with no extra rules proves the suite requirements', async () => {
    const report = await inspectDeclaredRequirements(
      await repository({ backlogRoots: ['docs/backlog'] }),
    );
    expect(report.loadBearing).toBe(true);
    expect(report.outcomes.length).toBeGreaterThanOrEqual(5);
    expect(report.outcomes.every((outcome) => outcome.failure === null)).toBe(true);
    const summary = describeDeclaredRequirements(report);
    expect(summary).toStartWith('✅ backlog declaration:');
    expect(summary).toContain('participants bites from');
    expect(summary).toContain('category bites from');
    expect(summary).toContain('priority bites from');
    expect(summary.split('created bites from').length - 1).toBe(1);
    expect(
      describeDeclaredRequirements({
        declaration: report.declaration,
        outcomes: [],
        loadBearing: false,
      }),
    ).toContain('declares no required field');
  });

  test('backlog --write removing suite copies leaves declared-requirements green without warnings', async () => {
    const root = await repository({
      requiredFields: [{ field: 'participants', since: '2026-09-01 23:02 +00:00' }],
    });
    await writeFile(
      path.join(root, 'docs/backlog/inbox/2026-12-27-sample.md'),
      [
        '---',
        'title: Sample task',
        'description: Keeps the backlog non-empty so backlog --write exercises the passport.',
        'status: inbox',
        'created: 2026-12-27 10:00 +00:00',
        'updated: 2026-12-27 10:00 +00:00',
        'participants:',
        '  - role: authored',
        '    who: fixture runner',
        '    at: 2026-12-27 10:00 +00:00',
        'category: improvement',
        'priority: normal',
        '---',
        '',
        'body',
        '',
      ].join('\n'),
    );
    const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
    const written = await runProcess(
      ['bun', cli, 'backlog', '--write', root],
      process.cwd(),
    );
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toContain('removed rules.requiredFields participants');
    const passport = await Bun.file(path.join(root, '.passport.json')).json();
    expect(passport.rules).toBeUndefined();
    const checked = await runProcess(
      ['bun', cli, 'declared-requirements', root],
      process.cwd(),
    );
    expect(checked.exitCode).toBe(0);
    expect(checked.stdout).toStartWith('✅ backlog declaration:');
    expect(checked.stdout).not.toContain('⚠️');
  });

  /*
   * The threshold that reaches past its own day is the failure the silent half
   * exists to catch, and it is invisible to any one-sided reading.
   */
  test('a threshold reaching past its day is named as the failure it is', async () => {
    const root = await repository({
      requiredFields: [{ field: 'owner', since: '2026-09-01' }],
    });
    const report = await inspectDeclaredRequirements(root);
    expect(report.outcomes[0]?.namedTheDayBefore).toEqual([]);
    /* The same shape, asserted as a message, so a failure reads as a diagnosis. */
    const failed = describeDeclaredRequirements({
      declaration: report.declaration,
      outcomes: [
        {
          field: 'owner',
          since: '2026-09-01',
          named: ['owner'],
          namedTheDayBefore: ['owner'],
          failure: 'a task dated 2026-08-31 was answered with [owner]',
          unexamined: false,
        },
      ],
      loadBearing: false,
    });
    expect(failed).toStartWith('❌');
    expect(failed).toContain('1 of 1 declared requirement(s) do not hold');
  });
});

/*
 * "Could not be examined" is not "does not hold". A consumer met a headline
 * saying four of four requirements had failed above a detail saying neither
 * half proved anything: the detail was honest and the headline was not.
 */
describe('a case that could not be examined is its own outcome', () => {
  const unexamined: DeclaredRequirementReport = {
    declaration: {
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture' },
      rules: { requiredFields: [{ field: 'owner', since: '2026-09-01' }] },
    },
    outcomes: [
      {
        field: 'owner',
        since: '2026-09-01',
        named: [],
        namedTheDayBefore: [],
        failure:
          'the fixture was not read as a task (0 and 0 seen), so neither half of this case proves anything',
        unexamined: true,
      },
    ],
    loadBearing: false,
  };

  test('the summary says nothing was proved rather than that it failed', () => {
    const text = describeDeclaredRequirements(unexamined);
    expect(text).toStartWith('⚠️');
    expect(text).toContain('could not be examined, so this says nothing about them');
    expect(text).not.toContain('do not hold');
  });
});

/*
 * The classifier, exercised on all four of its answers. Two cannot be reached
 * through the fixtures while the checker is correct — a threshold reaching past
 * its own day is the regression this guard exists to catch — and a branch that
 * has never been called is a branch nobody has checked.
 */
describe('what makes one requirement fail its case', () => {
  const held: Parameters<typeof requirementFailure>[0] = {
    field: 'owner',
    day: '2026-09-01',
    dayBefore: '2026-08-31',
    boundary: { named: ['owner'], tasks: 1 },
    earlier: { named: [], tasks: 1 },
  };

  test('a requirement that names itself and stays silent before holds', () => {
    expect(requirementFailure(held)).toBeNull();
  });

  /* And it is not a verdict: "could not be examined" is its own outcome. */
  test('an unread fixture proves neither half, and says so rather than failing', () => {
    const outcome = requirementFailure({
      ...held,
      boundary: { named: [], tasks: 0 },
    });
    expect(outcome?.unexamined).toBe(true);
    expect(outcome?.message).toContain('neither half of this case proves anything');
  });

  test('a requirement answered with another field does not name what it is about', () => {
    expect(
      requirementFailure({
        ...held,
        boundary: { named: ['owner', 'implementation-repository'], tasks: 1 },
      })?.message,
    ).toContain('does not name what it is about');
  });

  test('a threshold answering the day before reaches past the day it declares', () => {
    expect(
      requirementFailure({ ...held, earlier: { named: ['owner'], tasks: 1 } })?.message,
    ).toContain('reaches past the day it declares');
  });
});

/*
 * `--report` lives in the usage line every operation shares, so it read as
 * supported by `backlog` and was discarded: a consumer passed a path, got exit
 * 0 and no file, and not a word on stderr. An accepted flag that does nothing
 * is worse than an unknown one, because an unknown one complains — and it put
 * `outsideFindings`, the number that says whether `findings` is the whole
 * answer, out of reach of anyone using the command rather than the API.
 */
describe('the backlog report a consumer asked to be written', () => {
  test('--report writes a document carrying what the summary says', async () => {
    const root = await tempRoot('backlog-report-');
    await mkdir(path.join(root, 'docs/backlog/done'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/backlog/done/2026-09-01-a.md'),
      [
        '---',
        'title: A task',
        'status: done',
        '---',
        '',
        'See inbox/2026-06-02-*.md.',
        '',
      ].join('\n'),
    );
    const reportFile = path.join(root, 'report.json');
    const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
    const reported = await runProcess(
      ['bun', cli, 'backlog', root, '--report', reportFile],
      process.cwd(),
    );
    expect(reported.exitCode).toBe(0);
    const document = await Bun.file(reportFile).json();
    expect(document.schema).toBe('backlog-contract-report/v1');
    expect(document.tasks).toBe(1);
    expect(document.outsideFindings).toBe(1);
    expect(document.unexamined.patterns).toBe(1);
  });
});

/**
 * The copy that leaves the repository carries what was named, not what was left.
 *
 * The declaration is written into a temporary root so the requirement can be
 * exercised against a fixture, and that copy used to be a denylist: it dropped
 * two known fields and carried everything else. The document has since grown
 * fields its author could not have anticipated — who the work is for, who the
 * money goes to, what proves it — and a denylist carries every one of them by
 * default, because nobody remembers to add a field to a list of exclusions.
 */
describe('the copy made for a fixture carries only what the fixture needs', () => {
  const declaration: Passport = {
    schemaVersion: 1,
    identity: {
      repositoryId: 'owner/repo',
      project: 'thing',
      policy: 'own-private',
    },
    source: {
      repositoryId: 'owner/source',
      policy: 'public-source',
      documentationRoot: 'docs',
    },
    layout: { backlogRoots: ['data/backlog'], documentationRoots: ['data/docs'] },
    rules: { requiredFields: [{ field: 'owner', since: '2026-09-01' }] },
    domain: {
      client: { key: 'a-client', contact: 'a-contact' },
      finance: { accounted: true, beneficiary: 'a-beneficiary', evidence: 'an-invoice' },
      orderSource: { channel: 'a-channel' },
    },
  };

  test('the requirements travel', () => {
    expect(portableDeclaration(declaration).rules.requiredFields).toEqual([
      { field: 'owner', since: '2026-09-01' },
    ]);
  });

  /* The paths describe the real tree, and the fixture is not it. */
  test('the repository layout does not travel', () => {
    expect(JSON.stringify(portableDeclaration(declaration))).not.toContain(
      'data/backlog',
    );
  });

  test('nothing about the client, the money or the order travels', () => {
    const text = JSON.stringify(portableDeclaration(declaration));

    for (const value of [
      'a-client',
      'a-contact',
      'a-beneficiary',
      'an-invoice',
      'a-channel',
    ]) {
      expect(`${value}:${text.includes(value)}`).toBe(`${value}:false`);
    }
  });

  /* A repository that declares nothing still yields a usable fixture declaration. */
  test('no declaration still produces one the fixture can use', () => {
    expect(portableDeclaration(null)).toEqual({
      schemaVersion: 1,
      identity: { repositoryId: 'fixture' },
      rules: {},
    });
  });
});

/** A field the fixture writes by itself has to be withheld too, or its rule reads as broken. */
test('a required field the header of the fixture always writes is exercised', async () => {
  const root = await repository({
    requiredFields: [{ field: 'status', since: '2026-09-01' }],
  });

  const report = await inspectDeclaredRequirements(root);

  expect(report.outcomes.map((outcome) => outcome.named)).toEqual([['status']]);
  expect(report.outcomes[0]?.failure).toBeNull();
  expect(report.loadBearing).toBe(true);
});

/** The suite asks its own fields of the fixture as well, from an hour a new requirement is past. */
test('a requirement declared after the ones of the suite is answered alone', async () => {
  const root = await repository({
    requiredFields: [{ field: 'owner', since: '2026-12-01' }],
  });
  const report = await inspectDeclaredRequirements(root);
  expect(report.outcomes[0]?.named).toEqual(['owner']);
  expect(report.loadBearing).toBe(true);
});
