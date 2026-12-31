import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { parsePassportForCatalog, readPassport } from '../src/passport.ts';
import { backlogSettingsFromPassport, declaredLayout } from '../src/passport-content.ts';
import { verifyRepositoryIdentity } from '../src/passport-repository-verification.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  DEFAULT_FIELD_ORDER,
  headerOrder,
  REFUSED_HEADER_FIELDS,
  refusedHeaderFieldReason,
} from '../src/repository-layout-schema.ts';
import {
  initialiseGit,
  minimal,
  writePassportRepository,
} from './passport-test-helpers.ts';

const tempRoot = temporaryRoots();
const repository = (files: Record<string, string>) =>
  writePassportRepository(tempRoot, files);

describe('the header order is the suite order, and a repository only adds to it', () => {
  const withRules = (rules: object) =>
    PassportSchema.safeParse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
      rules,
    });
  const messages = (rules: object) =>
    withRules(rules).error?.issues.map(
      (issue) => `${issue.path.join('.')}: ${issue.message}`,
    ) ?? [];
  const settled = (rules: object) => {
    const parsed = withRules(rules);
    if (!parsed.success) throw new Error(parsed.error.message);
    return parsed.data;
  };

  test('with nothing declared the order is the suite order, the number of the document on its last line', () => {
    const order = declaredLayout(settled({})).fieldOrder;
    expect(order).toEqual([...DEFAULT_FIELD_ORDER]);
    expect(order.slice(-4)).toEqual(['handoffId', 'origin', 'voices', 'id']);
    expect(headerOrder(undefined)).toEqual(order);
  });

  test('a field of its own is one entry with its reason, and stands between the suite order and the number', () => {
    const declaration = settled({
      headerFields: [
        { field: 'feedback', reason: 'ids of the reports this task closes' },
        { field: 'target', reason: 'the live project an operation acts on' },
      ],
    });
    const expected = [...DEFAULT_FIELD_ORDER.slice(0, -1), 'feedback', 'target', 'id'];
    expect(declaredLayout(declaration).fieldOrder).toEqual(expected);
    expect(backlogSettingsFromPassport(declaration).fieldOrder).toEqual(expected);
  });

  test('an entry that adds nothing is refused by name', () => {
    expect(messages({ headerFields: [{ field: 'voices', reason: 'x' }] })).toEqual([
      'rules.headerFields.0.field: voices is already in the suite order; remove the entry, or let `devkit quality backlog --write` remove it',
    ]);
    expect(
      messages({
        headerFields: [
          { field: 'feedback', reason: 'x' },
          { field: 'feedback', reason: 'y' },
        ],
      }),
    ).toEqual([
      'rules.headerFields.1.field: feedback is declared at entries 0 and 1; declare a field once',
    ]);
    expect(
      messages({
        referenceFields: ['related', 'depends-on', 'blocked-by'],
        headerFields: [{ field: 'blocked-by', reason: 'x' }],
      }),
    ).toEqual([
      'rules.headerFields.0.field: blocked-by is declared in rules.referenceFields, which already places it beside the references; remove the entry',
    ]);
    expect(messages({ headerFields: [{ field: 'feedback', reason: '' }] })[0]).toMatch(
      /^rules\.headerFields\.0\.reason: /,
    );
  });

  test('a field refused in every header cannot come back through a declaration', () => {
    for (const field of Object.keys(REFUSED_HEADER_FIELDS)) {
      expect(messages({ headerFields: [{ field, reason: 'x' }] })).toEqual([
        `rules.headerFields.0.field: ${field} is refused in every task header: it ${REFUSED_HEADER_FIELDS[field]}`,
      ]);
    }
    expect(Object.keys(REFUSED_HEADER_FIELDS).sort()).toEqual([
      'responsible',
      'reviews',
      'type',
    ]);
  });

  /* The copy that added three, lost a field the suite gained later, and pinned it with a reason. */
  const copyAddingThree = {
    values: [
      ...DEFAULT_FIELD_ORDER.filter(
        (field) => !['footprint', 'voices', 'id'].includes(field),
      ),
      'target',
      'feedback',
      'voices',
    ],
    reason: 'one field cannot be declared without naming the order',
  };

  test('a passport still declaring the whole order is told its own migration', () => {
    const one = messages({ fieldOrder: DEFAULT_FIELD_ORDER });
    expect(one).toHaveLength(1);
    expect(one[0]).toStartWith('rules.fieldOrder: is removed: ');
    expect(one[0]).toContain('nothing here needs an entry of its own, so delete the key');
    expect(one[0]).not.toContain('back in the order');

    const three = messages({ fieldOrder: copyAddingThree });
    expect(three).toHaveLength(1);
    expect(three[0]).toContain('move target, feedback into rules.headerFields');
    expect(three[0]).toContain('footprint, id are back in the order once the key goes');
    expect(three[0]).toContain('devkit quality backlog --write');
    expect(three[0]).not.toContain('differs from the suite order');

    const moved = messages({ fieldOrder: ['status', 'title', 'type'] });
    expect(moved[0]).toContain('drop type: refused in every task header');
    expect(moved[0]).toContain('the listed order differs from the suite order');
  });

  test('the migration names only what still needs an entry, once', () => {
    /* A declared reference field is placed by referenceFields; an entry would be refused. */
    const referenced = messages({
      referenceFields: ['blocked-by'],
      fieldOrder: ['title', 'status', 'updated', 'blocked-by', 'feedback', 'feedback'],
    });
    expect(referenced).toHaveLength(1);
    expect(referenced[0]).toContain('move feedback into rules.headerFields');
    expect(referenced[0]).not.toContain('blocked-by into');
    /* Following the advice is accepted: what it named is then valid. */
    expect(
      withRules({
        referenceFields: ['blocked-by'],
        headerFields: [{ field: 'feedback', reason: 'x' }],
      }).success,
    ).toBe(true);

    const halfway = messages({
      headerFields: [{ field: 'feedback', reason: 'x' }],
      fieldOrder: [...DEFAULT_FIELD_ORDER, 'feedback'],
    });
    expect(halfway).toEqual([
      expect.stringContaining(
        'nothing here needs an entry of its own, so delete the key',
      ),
    ]);

    expect(messages({ fieldOrder: null })).toEqual([
      expect.stringContaining(
        'this value is not a list of field names, so delete the key',
      ),
    ]);
  });

  test('a name an object inherits is an ordinary field, not a refused one', () => {
    expect(refusedHeaderFieldReason('constructor')).toBeUndefined();
    expect(refusedHeaderFieldReason('type')).toBe(REFUSED_HEADER_FIELDS.type);
    expect(
      withRules({ headerFields: [{ field: 'constructor', reason: 'x' }] }).success,
    ).toBe(true);
  });

  test('the catalog reads both shapes and keeps the repository', () => {
    for (const rules of [
      { fieldOrder: copyAddingThree },
      { fieldOrder: DEFAULT_FIELD_ORDER },
      { headerFields: [{ field: 'feedback', reason: 'x' }] },
    ]) {
      const declaration = parsePassportForCatalog({
        text: JSON.stringify({
          schemaVersion: 1,
          identity: { repositoryId: 'owner/repo' },
          rules,
        }),
        root: '/catalog',
      });
      expect(declaration.identity.repositoryId).toBe('owner/repo');
    }
    const retired = parsePassportForCatalog({
      text: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo' },
        rules: { fieldOrder: copyAddingThree },
      }),
      root: '/catalog',
    });
    expect(declaredLayout(retired).fieldOrder).toEqual([...DEFAULT_FIELD_ORDER]);
  });

  /*
   * An entry right for the suite it was written against stays readable when a later suite takes
   * the field in: the catalog judges the shape, and the derived order holds each field once.
   */
  test('the catalog keeps a repository whose entry a later suite order took in', () => {
    const declaration = parsePassportForCatalog({
      text: JSON.stringify({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo' },
        rules: {
          referenceFields: ['related', 'depends-on', 'blocked-by'],
          headerFields: [
            { field: 'voices', reason: 'x' },
            { field: 'blocked-by', reason: 'x' },
            { field: 'feedback', reason: 'x' },
          ],
        },
      }),
      root: '/catalog',
    });
    expect(declaredLayout(declaration).fieldOrder).toEqual([
      ...DEFAULT_FIELD_ORDER.slice(0, -1),
      'blocked-by',
      'feedback',
      'id',
    ]);
    expect(withRules({ headerFields: [{ field: 'voices', reason: 'x' }] }).success).toBe(
      false,
    );
  });
});

describe('a declared repository identity is verified against its checkout', () => {
  test('the reader accepts the same repository key in declaration and origin', async () => {
    const root = await repository({ '.passport.json': JSON.stringify(minimal) });
    await initialiseGit(root, ['git@github.com:owner/repo.git']);

    expect((await readPassport(root))?.identity.repositoryId).toBe('owner/repo');
  });

  test('a mismatch names both values and both sources', async () => {
    const root = await repository({ '.passport.json': JSON.stringify(minimal) });
    await initialiseGit(root, ['https://github.com/owner/another.git']);

    const failure: string = await readPassport(root).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : ''),
    );
    expect(failure).toContain('.passport.json identity.repositoryId is owner/repo');
    expect(failure).toContain(
      '.git remote.origin.url is owner/another; the two identity sources disagree',
    );
  });

  test('a fork declares the different repository its origin intentionally follows', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({
        ...minimal,
        identity: {
          ...minimal.identity,
          originRepositoryId: 'upstream/repo',
        },
      }),
    });
    await initialiseGit(root, ['ssh://git@github.com/upstream/repo.git']);

    expect((await readPassport(root))?.identity.originRepositoryId).toBe('upstream/repo');
  });

  test('no git checkout, no origin and several origin urls stay three unverified states', async () => {
    const withoutGit = await repository({});
    const withoutOrigin = await repository({});
    await initialiseGit(withoutOrigin, []);
    const ambiguousOrigin = await repository({});
    await initialiseGit(ambiguousOrigin, [
      'git@github.com:owner/repo.git',
      'https://github.com/owner/mirror.git',
    ]);
    const declaration = PassportSchema.parse(minimal);

    expect(await verifyRepositoryIdentity(withoutGit, declaration)).toEqual({
      status: 'unverified',
      reason: 'not-a-git-checkout',
    });
    expect(await verifyRepositoryIdentity(withoutOrigin, declaration)).toEqual({
      status: 'unverified',
      reason: 'origin-missing',
    });
    expect(await verifyRepositoryIdentity(ambiguousOrigin, declaration)).toEqual({
      status: 'unverified',
      reason: 'origin-ambiguous',
    });
  });

  test('an origin override equal to repositoryId is another unexplained copy', () => {
    expect(() =>
      PassportSchema.parse({
        ...minimal,
        identity: { ...minimal.identity, originRepositoryId: 'owner/repo' },
      }),
    ).toThrow(/repeats identity\.repositoryId/);
  });
});
