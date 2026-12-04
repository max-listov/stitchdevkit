import { describe, expect, test } from 'bun:test';
import {
  backlogSettingsFromPassport,
  declaredLayout,
  repositoryContentFromPassport,
} from '../src/passport-content.ts';
import { repositoryMembersFromPassport } from '../src/passport-members.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import { DEFAULT_FIELD_ORDER } from '../src/repository-layout-schema.ts';
import {
  minimal,
  pinnedBacklogRoots,
  pinnedDocumentationRoots,
} from './passport-test-helpers.ts';

/**
 * The mapping the file's old name cost, paid once.
 *
 * It used to be free because the declaration was derived from these settings by
 * omitting one key — which is exactly why the document could hold nothing that
 * was not a setting of this one reader.
 */
describe('the sectioned declaration becomes the checker settings', () => {
  test('each section lands where the flat settings expect it', () => {
    const declaration = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
      layout: {
        backlogRoots: pinnedBacklogRoots,
        documentationRoots: pinnedDocumentationRoots,
      },
      rules: {
        requiredFields: [{ field: 'participants', since: '2026-09-01' }],
        referenceFields: ['related'],
      },
    });

    expect(backlogSettingsFromPassport(declaration)).toEqual({
      repositoryKey: 'owner/repo',
      backlogRoots: ['docs/backlog'],
      documentationRoots: ['docs'],
      referenceFields: ['related'],
      requiredFields: [{ field: 'participants', since: '2026-09-01' }],
    });
  });

  /*
   * A field a repository did not declare must stay absent rather than arrive as
   * an explicit undefined: the checker's own defaults are the floor, and a key
   * present with no value would overwrite them with nothing.
   */
  test('what was not declared is absent, not undefined', () => {
    const settings = backlogSettingsFromPassport(PassportSchema.parse(minimal));

    expect(Object.keys(settings)).toEqual(['repositoryKey']);
  });
});

/**
 * The content inspector needs facts a small repository has no reason to state,
 * so they are optional in the document and demanded by the one reader that
 * cannot work without them — and only the ones that have no default. A field
 * with a default is an answer already, and demanding it produced a version
 * where the schema refused the default written out and this reader refused it
 * left out.
 */
describe('the content inspector demands what it needs, by name', () => {
  test('a declaration without a layout is refused naming every field that has no default', () => {
    expect(() => repositoryContentFromPassport(PassportSchema.parse(minimal))).toThrow(
      /identity\.policy, layout\.surfaces/,
    );
  });

  /*
   * Each half of that guard on its own. The test above passes while either half
   * works, so it cannot say which one does — a declaration complete but for its
   * surfaces was the case that proved it.
   */
  test('a declaration missing only its surfaces names only its surfaces', () => {
    expect(() =>
      repositoryContentFromPassport(
        PassportSchema.parse({
          schemaVersion: 1,
          identity: {
            repositoryId: 'owner/repo',
            policy: 'public-source',
          },
          layout: {
            documentationRoots: pinnedDocumentationRoots,
            backlogRoots: pinnedBacklogRoots,
          },
        }),
      ),
    ).toThrow(/needs layout\.surfaces in/);
  });

  test('a written role is refused for exactly the two the shape answers', () => {
    /*
     * The field exists now, and the original reason for its absence survives
     * narrowed: `source` and `private-workspace` are what the shape says, so
     * writing one is a second copy to keep in step. The other two the shape
     * cannot say at all.
     */
    for (const role of ['source', 'private-workspace']) {
      expect(() =>
        PassportSchema.parse({
          ...minimal,
          identity: { ...minimal.identity, role },
        }),
      ).toThrow(/role/);
    }
    const declarable: readonly ('acceptance-stand' | 'product-companion')[] = [
      'acceptance-stand',
      'product-companion',
    ];
    for (const role of declarable) {
      expect(
        PassportSchema.parse({
          ...minimal,
          identity: { ...minimal.identity, role },
        }).identity.role,
      ).toBe(role);
    }
  });

  /*
   * The rule that was lost when the reader moved and the schema holding it did
   * not: two entries for one path is not a preference between them, and the
   * finder takes whichever comes first, so a repository could call one directory
   * deliverable and internal at once and be told it conforms.
   */
  test('one path classified twice is refused, naming the path', () => {
    expect(() =>
      repositoryContentFromPassport(
        PassportSchema.parse({
          schemaVersion: 1,
          identity: {
            repositoryId: 'owner/repo',
            policy: 'public-source',
          },
          layout: {
            documentationRoots: pinnedDocumentationRoots,
            backlogRoots: pinnedBacklogRoots,
            surfaces: [
              { path: 'src', classification: 'deliverable' },
              { path: 'src', classification: 'internal' },
            ],
          },
        }),
      ),
    ).toThrow(/layout\.surfaces classifies src more than once/);
  });

  test('a complete declaration passes through with its sections flattened', () => {
    const declaration = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo', policy: 'public-source' },
      layout: {
        documentationRoots: pinnedDocumentationRoots,
        backlogRoots: pinnedBacklogRoots,
        surfaces: [{ path: 'src', classification: 'deliverable' }],
      },
    });

    expect(repositoryContentFromPassport(declaration)).toEqual({
      schemaVersion: 1,
      repositoryId: 'owner/repo',
      role: 'source',
      policy: 'public-source',
      documentationRoots: ['docs'],
      backlogRoots: ['docs/backlog'],
      surfaces: [{ path: 'src', classification: 'deliverable' }],
    });
  });

  /*
   * The pairing the two documents used to state separately: content that may
   * travel and a workspace that is private are a contradiction, and which of
   * the two files checked it depended on which was read.
   */
  test('a private workspace whose content may travel is a contradiction', () => {
    expect(() =>
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo', policy: 'public-source' },
        source: {
          repositoryId: 'owner/source',
          policy: 'public-source',
          documentationRoot: 'docs',
        },
      }),
    ).toThrow(/must be own-private/);
  });
});

/*
 * A default that ships is a rule that runs; a default retyped into a file is a
 * copy of convention wearing the shape of a decision. Both fields of 0.87.0
 * arrived without a default and were therefore checked nowhere at all.
 */
/*
 * Two halves of one release demanded opposite things of one field: the schema
 * refused `["docs"]` as a copy of the default while this reader refused the
 * declaration that omitted it. The repository the default exists for had no
 * legal way to write the file, and its only way through was a `{ values,
 * reason }` whose reason was «otherwise the inspector refuses» — a record of a
 * deliberate choice turned into a toll. A consumer paid it in three
 * repositories.
 */
/*
 * A private source with a private working half is the ordinary case, and the
 * pair could not express it: the policy accepted two of three values, so such a
 * source had to keep a file nothing inside it reads — the state the pair exists
 * to leave.
 */
describe('a pair describes any source, and its lists come back collapsed', () => {
  test('a private source is paired by its private half', () => {
    const parsed = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/work', policy: 'own-private' },
      source: {
        repositoryId: 'owner/source',
        policy: 'own-private',
        documentationRoot: 'docs',
      },
    });
    expect(repositoryMembersFromPassport(parsed)).toEqual([
      { repositoryId: 'owner/work', role: 'private-workspace', policy: 'own-private' },
      {
        repositoryId: 'owner/source',
        role: 'source',
        policy: 'own-private',
        documentationRoot: 'docs',
      },
    ]);
  });

  /*
   * `'values' in value` is wrong and reports nothing: an array carries `values`
   * as its iterator, so a plain list takes the object branch and expands into a
   * function. One consumer shipped that. The collapse belongs here.
   */
  test('both written shapes and the absent field give one list', () => {
    const bare = declaredLayout(
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo' },
      }),
    );
    expect(bare.documentationRoots).toEqual(['docs']);
    expect(bare.backlogRoots).toEqual(['docs/backlog']);
    expect(bare.referenceFields).toEqual(['related', 'depends-on']);
    expect(bare.fieldOrder).toEqual([...DEFAULT_FIELD_ORDER]);

    const pinned = declaredLayout(
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo' },
        layout: { documentationRoots: { values: ['docs'], reason: 'pinned on purpose' } },
      }),
    );
    expect(pinned.documentationRoots).toEqual(bare.documentationRoots);

    const written = declaredLayout(
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo' },
        layout: { documentationRoots: ['data/docs'] },
      }),
    );
    expect(written.documentationRoots).toEqual(['data/docs']);
  });
});

describe('content inspection reads the default rather than demanding it be written', () => {
  const withLayout = (layout: object) =>
    PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo', policy: 'public-source' },
      layout,
    });

  test('a repository whose roots are the defaults declares neither and is inspected', () => {
    const content = repositoryContentFromPassport(
      withLayout({ surfaces: [{ path: 'docs', classification: 'deliverable' }] }),
    );
    expect(content.documentationRoots).toEqual(['docs']);
    expect(content.backlogRoots).toEqual(['docs/backlog']);
  });

  /* What has no default is still demanded: neither can be guessed. */
  test('the fields with no default are still refused by name', () => {
    expect(() =>
      repositoryContentFromPassport(
        PassportSchema.parse({
          schemaVersion: 1,
          identity: { repositoryId: 'owner/repo' },
          layout: { surfaces: [{ path: 'docs', classification: 'deliverable' }] },
        }),
      ),
    ).toThrow(/needs identity\.policy/);
    expect(() => repositoryContentFromPassport(withLayout({}))).toThrow(
      /needs layout\.surfaces/,
    );
  });
});

/**
 * One field cannot mean two things depending on which reader sees it.
 *
 * `layout.backlogRoots: []` parsed in the declaration and was refused by the
 * checker with `Too small`, so a repository could declare it, have its content
 * inspected against it, and then meet a schema error naming neither the field's
 * meaning nor the document it came from. Declaring none and declaring nothing
 * are different statements, and both are legal.
 */
describe('declaring no backlog is a statement, not a mistake', () => {
  test('the declaration and the checker settings agree that none is legal', () => {
    const declaration = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
      layout: { backlogRoots: [] },
    });

    expect(backlogSettingsFromPassport(declaration).backlogRoots).toEqual([]);
  });

  /* The control: declaring nothing is still absent, so the defaults still apply. */
  test('declaring nothing leaves the field absent', () => {
    const declaration = PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/repo' },
    });

    expect(backlogSettingsFromPassport(declaration).backlogRoots).toBeUndefined();
  });
});
