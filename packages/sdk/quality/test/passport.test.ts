import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPassport, readPassportForCatalog } from '../src/passport.ts';
import { PassportSchema } from '../src/passport-schema.ts';
import {
  minimal,
  pinnedDocumentationRoots,
  writePassportRepository,
} from './passport-test-helpers.ts';

const tempRoot = temporaryRoots();
const repository = (files: Record<string, string>) =>
  writePassportRepository(tempRoot, files);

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
describe('a declaration read for a catalog tolerates the keys its reader has not met', () => {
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

  test('so it is with a section and with a key at any depth, and what it knows beside them stays', async () => {
    const root = await repository({
      '.passport.json': JSON.stringify({
        ...minimal,
        sectionOfALaterRelease: { any: 1 },
        identity: { ...minimal.identity, later: true },
        presentation: { version: 1, icon: 'lucide:box', later: true },
        layout: {
          surfaces: [{ path: 'docs', classification: 'internal', later: true }],
        },
      }),
    });
    await expect(readPassport(root)).rejects.toThrow(
      /Unrecognized key: "sectionOfALaterRelease"/,
    );
    const read: unknown = await readPassportForCatalog(root);
    expect(read).toEqual({
      ...minimal,
      presentation: { version: 1, icon: 'lucide:box' },
      layout: { surfaces: [{ path: 'docs', classification: 'internal' }] },
    });
  });

  test('beside an unknown key a wrong value and another version are refused as ever', async () => {
    const wrong = await repository({
      '.passport.json': JSON.stringify({
        ...minimal,
        later: true,
        layout: { surfaces: 'docs' },
      }),
    });
    await expect(readPassportForCatalog(wrong)).rejects.toThrow('layout.surfaces');
    const next = await repository({
      '.passport.json': JSON.stringify({ ...minimal, later: true, schemaVersion: 2 }),
    });
    await expect(readPassportForCatalog(next)).rejects.toThrow('Accepted: 1');
  });

  test('a section that only shows the project and is wrong is left out, and the repository stays', async () => {
    const wrong = {
      about: [
        { site: 'https://example.com' },
        { description: 'Описание' },
        { description: 'x'.repeat(141) },
        { description: 'A tool', site: 'http://example.com' },
        'A tool',
      ],
      presentation: [{ version: 2 }, { version: 1, icon: 7 }, 'lucide:box'],
    };
    const layout = { surfaces: [{ path: 'docs', classification: 'internal' }] };
    for (const [section, values] of Object.entries(wrong))
      for (const value of values) {
        const root = await repository({
          '.passport.json': JSON.stringify({ ...minimal, layout, [section]: value }),
        });
        await expect(readPassport(root)).rejects.toThrow(section);
        const read: unknown = await readPassportForCatalog(root);
        expect(read).toEqual({ ...minimal, layout });
      }
    /* The control: one of them wrong takes away itself alone, and beside it a wrong root is refused. */
    const about = { description: 'A tool' };
    const face = { version: 1, icon: 'lucide:box' };
    const both = await repository({
      '.passport.json': JSON.stringify({
        ...minimal,
        about,
        presentation: { version: 2 },
      }),
      'other/.passport.json': JSON.stringify({
        ...minimal,
        about: {},
        presentation: face,
      }),
      'bad/.passport.json': JSON.stringify({ ...minimal, about: {}, layout: 'docs' }),
    });
    const [first, second]: unknown[] = [
      await readPassportForCatalog(both),
      await readPassportForCatalog(path.join(both, 'other')),
    ];
    expect(first).toEqual({ ...minimal, about });
    expect(second).toEqual({ ...minimal, presentation: face });
    await expect(readPassportForCatalog(path.join(both, 'bad'))).rejects.toThrow(
      'layout',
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
