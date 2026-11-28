import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  parsePassportForCatalog,
  readPassport,
  readPassportForCatalog,
} from '../src/passport.ts';
import {
  backlogSettingsFromPassport,
  declaredLayout,
  repositoryContentFromPassport,
} from '../src/passport-content.ts';
import {
  conflictingPairedSources,
  repositoryMembersFromPassport,
} from '../src/passport-members.ts';
import { verifyRepositoryIdentity } from '../src/passport-repository-verification.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  DEFAULT_FIELD_ORDER,
  headerOrder,
  REFUSED_HEADER_FIELDS,
  refusedHeaderFieldReason,
} from '../src/repository-layout-schema.ts';

const tempRoot = temporaryRoots();

async function repository(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('passport-');
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}

async function initialiseGit(root: string, origins: readonly string[]): Promise<void> {
  await requireProcess(['git', 'init', '--quiet', root], process.cwd());
  for (const origin of origins)
    await requireProcess(
      ['git', '-C', root, 'config', '--add', 'remote.origin.url', origin],
      process.cwd(),
    );
}

const minimal = {
  schemaVersion: 1,
  identity: { repositoryId: 'owner/repo' },
};
const pinnedDocumentationRoots = {
  values: ['docs'],
  reason: 'the content fixture intentionally pins the default documentation root',
};
const pinnedBacklogRoots = {
  values: ['docs/backlog'],
  reason: 'the content fixture intentionally pins the default backlog root',
};

/**
 * A repository used to state itself twice, and the two names are refused rather
 * than read.
 *
 * Silence is the dangerous answer and not a theoretical one: three readers call
 * this one, and each treats "no declaration" as "this repository declares
 * nothing", applies defaults and reports green — over requirements that have
 * simply stopped being read. A repository whose contract vanished would have
 * been told nothing at all.
 */
describe('a superseded name is refused, not ignored', () => {
  test('the old backlog contract is named, with what to write instead', async () => {
    const root = await repository({ '.backlog-contract.json': '{}' });

    await expect(readPassport(root)).rejects.toThrow(
      /\.backlog-contract\.json[\s\S]*no longer read[\s\S]*\.passport\.json/,
    );
  });

  test('the old quality config is named the same way', async () => {
    const root = await repository({ 'quality.config.json': '{}' });

    await expect(readPassport(root)).rejects.toThrow(
      /quality\.config\.json[\s\S]*no longer read/,
    );
  });

  test('both at once are named together, not one at a time', async () => {
    const root = await repository({
      '.backlog-contract.json': '{}',
      'quality.config.json': '{}',
    });

    const failure = await readPassport(root).catch((error: unknown) =>
      error instanceof Error ? error.message : '',
    );
    expect(failure).toContain('.backlog-contract.json and quality.config.json');
    expect(failure).toContain('are no longer read');
  });

  /*
   * The control, and the reason this is a refusal and not a blanket one: a
   * repository that declares nothing is a documented, legitimate case — the
   * defaults are what a single repository checking itself can honestly use.
   */
  test('a repository carrying neither name declares nothing, and that is not an error', async () => {
    const root = await repository({});

    expect(await readPassport(root)).toBeNull();
  });

  /*
   * This asserted the opposite until 0.109.0: a passport beside an old name was
   * read and the leftover ignored, so that a repository could write the new file
   * and delete the old one in either order. The window turned out to be the
   * dangerous state rather than a convenience — measured in this suite's own
   * private workspace, where a passport arrived without the layout section the old
   * file was still carrying, and nothing said that half the configuration had
   * stopped being read. The refusal costs one `rm` and names it.
   */
  test('a new declaration beside an old name is refused, naming both', async () => {
    const root = await repository({
      '.backlog-contract.json': '{}',
      '.passport.json': JSON.stringify(minimal),
    });

    await expect(readPassport(root)).rejects.toThrow(/states itself twice/);
    await expect(readPassport(root)).rejects.toThrow(/\.backlog-contract\.json/);
  });
});

/**
 * Neither file this replaces could say what shape it was, so a change would have
 * been noticed by watching a parse produce nonsense.
 */
describe('a version this package does not read is refused by name', () => {
  test('the refusal says what was accepted rather than listing issues', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({ ...minimal, schemaVersion: 2 }),
    });

    await expect(readPassport(root)).rejects.toThrow(
      /schemaVersion this package does not read\. Accepted: 1\./,
    );
  });

  /* The control: a wrong field is a different refusal and must not borrow this one. */
  test('a malformed declaration is refused as malformed, not as a version', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({ ...minimal, rules: { requiredFields: 'no' } }),
    });

    const failure = await readPassport(root).catch((error: unknown) =>
      error instanceof Error ? error.message : '',
    );
    expect(failure).toContain('is not a repository declaration');
    expect(failure).toContain('rules.requiredFields');
    expect(failure).not.toContain('Accepted: 1');
  });
});

/*
 * The aggregator that collects other repositories is never on their release. A key added to `rules`
 * since its version took a repository out of the catalog the day the repository updated.
 */
describe('a declaration read for a catalog tolerates the rule keys its reader has not met', () => {
  const future = { ...minimal, rules: { someRuleOfALaterRelease: { roots: ['src'] } } };

  test('the repository itself still refuses the key, and the catalog passes over it', async () => {
    const root = await repository({ '.passport.json': JSON.stringify(future) });
    await expect(readPassport(root)).rejects.toThrow(
      /rules: Unrecognized key: "someRuleOfALaterRelease"/,
    );
    const read = await readPassportForCatalog(root);
    expect(read?.identity.repositoryId).toBe('owner/repo');
  });

  test('a key it knows is judged exactly as the repository judges it', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({
        ...future,
        rules: { ...future.rules, requiredFields: 'no' },
      }),
    });
    const failure = await readPassportForCatalog(root).catch((error: unknown) =>
      error instanceof Error ? error.message : '',
    );
    expect(failure).toContain('rules.requiredFields');
  });

  test('anywhere but rules an unknown key is still the shape being refused', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({ ...minimal, layout: { somethingNew: true } }),
    });
    await expect(readPassportForCatalog(root)).rejects.toThrow(
      /layout: Unrecognized key: "somethingNew"/,
    );
  });

  test('the keys a release before this one wrote are read by both', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({
        ...minimal,
        rules: { scan: { roots: ['src'] }, deferred: {} },
      }),
    });
    expect((await readPassport(root))?.rules?.scan?.roots).toEqual(['src']);
    expect((await readPassportForCatalog(root))?.rules?.scan?.roots).toEqual(['src']);
  });
});

/*
 * A catalog lost a repository's identity, documentation and backlog roots because the icon its
 * declaration named was not on the disk it read: the icon is visual and takes no part in identity.
 */
describe('a declaration read for a catalog does not open the icon it names', () => {
  const withIcon = {
    ...minimal,
    presentation: { version: 1, asset: 'docs/brand/avatar.png' },
  };

  test('a missing icon refuses the repository and is passed over by the catalog', async () => {
    const root = await repository({ '.passport.json': JSON.stringify(withIcon) });

    await expect(readPassport(root)).rejects.toThrow(
      'presentation.asset does not exist: docs/brand/avatar.png',
    );
    const read = await readPassportForCatalog(root);
    expect(read?.identity.repositoryId).toBe('owner/repo');
    expect(read?.presentation).toEqual({ version: 1, asset: 'docs/brand/avatar.png' });
  });

  test('an icon that is not the image it says is refused by the repository alone', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify(withIcon),
      'docs/brand/avatar.png': 'not a png',
    });

    await expect(readPassport(root)).rejects.toThrow('presentation.asset');
    expect((await readPassportForCatalog(root))?.identity.repositoryId).toBe(
      'owner/repo',
    );
  });
});

describe('a declaration contains only facts that are not already implied', () => {
  test('a product equal to the repository key is a tautology', () => {
    expect(() =>
      PassportSchema.parse({
        schemaVersion: 1,
        identity: { repositoryId: 'owner/repo', project: 'owner/repo' },
      }),
    ).toThrow(/is this repository/);
  });

  test.each([
    ['layout.documentationRoots', { layout: { documentationRoots: ['docs'] } }],
    ['layout.backlogRoots', { layout: { backlogRoots: ['docs/backlog'] } }],
    ['rules.referenceFields', { rules: { referenceFields: ['related', 'depends-on'] } }],
  ])('%s refuses an unexplained copy of its default', (_field, sections) => {
    expect(() => PassportSchema.parse({ ...minimal, ...sections })).toThrow(
      /repeats the default/,
    );
  });

  test('the same value can be pinned when the reason is part of the declaration', () => {
    expect(
      PassportSchema.parse({
        ...minimal,
        layout: { documentationRoots: pinnedDocumentationRoots },
      }).layout?.documentationRoots,
    ).toEqual(pinnedDocumentationRoots);
  });
});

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

describe('the private half declares its source pair', () => {
  const paired = (workspace: string, source: string) =>
    PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: workspace },
      source: {
        repositoryId: source,
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    });

  test('the pair derives the carrier as a private workspace', () => {
    const declaration = paired('owner/work', 'owner/source');
    const withLayout = PassportSchema.parse({
      ...declaration,
      layout: {
        documentationRoots: ['internal-docs'],
        backlogRoots: [],
        surfaces: [{ path: 'internal-docs', classification: 'internal' }],
      },
    });
    expect(repositoryContentFromPassport(withLayout)).toMatchObject({
      repositoryId: 'owner/work',
      role: 'private-workspace',
      policy: 'own-private',
    });
  });

  test('one declaration exposes both repository identities to an aggregator', () => {
    expect(repositoryMembersFromPassport(paired('owner/work', 'owner/source'))).toEqual([
      {
        repositoryId: 'owner/work',
        role: 'private-workspace',
        policy: 'own-private',
      },
      {
        repositoryId: 'owner/source',
        role: 'source',
        policy: 'public-source',
        documentationRoot: 'docs',
      },
    ]);
  });

  test('two private halves naming one source are named together', () => {
    expect(
      conflictingPairedSources([
        paired('owner/work-b', 'owner/source'),
        paired('owner/work-a', 'owner/source'),
      ]),
    ).toEqual([
      'source owner/source is paired by owner/work-a, owner/work-b; one source is declared by one private half',
    ]);
  });

  test('one pair collected twice is not a conflict', () => {
    const declaration = paired('owner/work', 'owner/source');
    expect(conflictingPairedSources([declaration, declaration])).toEqual([]);
  });

  const declaring = (id: string, identity: object = {}, layout?: object) =>
    PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: id, ...identity },
      ...(layout === undefined ? {} : { layout }),
    });

  test('a paired source may declare itself when the two agree', () => {
    expect(
      conflictingPairedSources([
        paired('owner/work', 'owner/source'),
        declaring('owner/source', { policy: 'public-source' }),
      ]),
    ).toEqual([]);
  });

  test('a source silent about its policy contradicts nothing', () => {
    expect(
      conflictingPairedSources([
        paired('owner/work', 'owner/source'),
        declaring('owner/source'),
      ]),
    ).toEqual([]);
  });

  test('the two documents are held to the facts they share', () => {
    expect(
      conflictingPairedSources([
        paired('owner/work', 'owner/source'),
        declaring(
          'owner/source',
          { policy: 'client-source' },
          {
            documentationRoots: ['data/docs'],
          },
        ),
      ]),
    ).toEqual([
      'source owner/source declares policy client-source while owner/work pairs it as public-source; one repository has one policy',
      'source owner/source documents itself in data/docs while owner/work pairs it at docs; the aggregator would read a root the checkout does not keep',
    ]);
  });

  test('different sources are independent pairs', () => {
    expect(
      conflictingPairedSources([
        paired('owner/work-a', 'owner/source-a'),
        paired('owner/work-b', 'owner/source-b'),
      ]),
    ).toEqual([]);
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

  test('with nothing declared the order is the suite order, voices closing provenance', () => {
    const order = declaredLayout(settled({})).fieldOrder;
    expect(order).toEqual([...DEFAULT_FIELD_ORDER]);
    expect(order.slice(-4)).toEqual(['workItemId', 'handoffId', 'origin', 'voices']);
    expect(headerOrder(undefined)).toEqual(order);
  });

  test('a field of its own is one entry with its reason, and follows the suite order', () => {
    const declaration = settled({
      headerFields: [
        { field: 'feedback', reason: 'ids of the reports this task closes' },
        { field: 'target', reason: 'the live project an operation acts on' },
      ],
    });
    const expected = [...DEFAULT_FIELD_ORDER, 'feedback', 'target'];
    expect(declaredLayout(declaration).fieldOrder).toEqual(expected);
    expect(backlogSettingsFromPassport(declaration).fieldOrder).toEqual(expected);
  });

  test('an entry that adds nothing is refused by name', () => {
    expect(messages({ headerFields: [{ field: 'voices', reason: 'x' }] })).toEqual([
      'rules.headerFields.0.field: voices is already in the suite order; remove the entry',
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
    expect(Object.keys(REFUSED_HEADER_FIELDS).sort()).toEqual(['responsible', 'type']);
  });

  /* The copy that added one field to an older suite order. */
  const copyAddingVoices = DEFAULT_FIELD_ORDER;
  /* The copy that added three, lost a field the suite gained later, and pinned it with a reason. */
  const copyAddingThree = {
    values: [
      ...DEFAULT_FIELD_ORDER.filter(
        (field) => field !== 'footprint' && field !== 'voices',
      ),
      'target',
      'feedback',
      'voices',
    ],
    reason: 'one field cannot be declared without naming the order',
  };

  test('a passport still declaring the whole order is told its own migration', () => {
    const one = messages({ fieldOrder: copyAddingVoices });
    expect(one).toHaveLength(1);
    expect(one[0]).toStartWith('rules.fieldOrder: is removed: ');
    expect(one[0]).toContain('nothing here needs an entry of its own, so delete the key');
    expect(one[0]).not.toContain('back in the order');

    const three = messages({ fieldOrder: copyAddingThree });
    expect(three).toHaveLength(1);
    expect(three[0]).toContain('move target, feedback into rules.headerFields');
    expect(three[0]).toContain('footprint is back in the order once the key goes');
    expect(three[0]).toContain('devkit-quality backlog --write');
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
      { fieldOrder: copyAddingVoices },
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
      ...DEFAULT_FIELD_ORDER,
      'blocked-by',
      'feedback',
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

/**
 * A refusal a migrator reads while holding the file they just wrote by hand.
 */
describe('the refusals a migration actually meets', () => {
  test('a file declaring no version is told to add one, not told it declared a wrong one', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({ identity: { repositoryId: 'owner/repo' } }),
    });

    await expect(readPassport(root)).rejects.toThrow(
      /declares no schemaVersion\. Add "schemaVersion": 1\./,
    );
  });

  /* The control: a version that is present and wrong keeps the other sentence. */
  test('a file declaring an unknown version is told which is accepted', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({ ...minimal, schemaVersion: 7 }),
    });

    await expect(readPassport(root)).rejects.toThrow(
      /declares a schemaVersion this package does not read\. Accepted: 1\./,
    );
  });

  test('a truncated file names itself and the repository', async () => {
    const root = await repository({ '.passport.json': '{"schemaVersion": 1,' });

    const failure = await readPassport(root).catch((error: unknown) =>
      error instanceof Error ? error.message : '',
    );
    expect(failure).toContain('.passport.json');
    expect(failure).toContain(root);
    expect(failure).toContain('is not readable JSON');
  });

  test('the migration instruction names every field that moved', async () => {
    const root = await repository({ 'quality.config.json': '{}' });

    const failure: string = await readPassport(root).then(
      () => '',
      (error: unknown) => (error instanceof Error ? error.message : ''),
    );
    for (const moved of [
      'schemaVersion',
      'identity.repositoryId',
      'identity.role',
      'layout',
      'rules.deferred',
      'registeredKeys',
    ]) {
      expect(`${moved}:${failure.includes(moved)}`).toBe(`${moved}:true`);
    }
  });

  /*
   * A superseded name that is present but cannot be read still counts as present:
   * a directory of that name is a refusal, not "no file".
   */
  test('a superseded name that is a directory is refused', async () => {
    const root = await repository({});
    await mkdir(path.join(root, 'quality.config.json'));

    await expect(readPassport(root)).rejects.toThrow('no longer read');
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
