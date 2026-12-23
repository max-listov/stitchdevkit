import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { repositoryContentFromPassport } from '../src/passport-content.ts';
import {
  conflictingPairedSources,
  repositoryMembersFromPassport,
} from '../src/passport-members.ts';
import { PassportCatalogSchema, PassportSchema } from '../src/passport-schema.ts';

const tempRoot = temporaryRoots();

describe('the private half declares its source pair', () => {
  const paired = (
    workspace: string,
    source: string,
    policy: 'public-source' | 'client-source' = 'public-source',
  ) =>
    PassportSchema.parse({
      schemaVersion: 1,
      identity: { repositoryId: workspace },
      source: {
        repositoryId: source,
        policy,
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
        paired('owner/work', 'owner/source', 'client-source'),
        declaring(
          'owner/source',
          { policy: 'public-source' },
          {
            documentationRoots: ['data/docs'],
          },
        ),
      ]),
    ).toEqual([
      'source owner/source declares policy public-source while owner/work pairs it as client-source; one repository has one policy',
      'source owner/source documents itself in data/docs while owner/work pairs it at docs; the aggregator would read a root the checkout does not keep',
    ]);
  });

  test('client source passport forbids identity.policy client-source while catalog keeps migration tolerance and minimal client passport passes paired and CLI checks', async () => {
    const legacyClientPassport = {
      schemaVersion: 1,
      identity: {
        repositoryId: 'owner/client-app',
        project: 'client-app',
        productName: 'Client App',
        policy: 'client-source',
      },
      presentation: { version: 1, asset: 'docs/brand/avatar.png' },
    };
    const ownParse = PassportSchema.safeParse(legacyClientPassport);
    expect(ownParse.success).toBe(false);
    if (!ownParse.success) {
      expect(ownParse.error.issues).toHaveLength(1);
      expect(ownParse.error.issues[0]?.path).toEqual(['identity', 'policy']);
      expect(ownParse.error.issues[0]?.message).toContain('source.policy');
    }
    /* One-release migration window: catalog readers still parse legacy client-source passports. */
    const catalogParse = PassportCatalogSchema.safeParse(legacyClientPassport);
    expect(catalogParse.success).toBe(true);

    /* Minimal client source passport without identity.policy passes PassportSchema, PassportCatalogSchema and paired -dev checks. */
    const minimalClientPassport = {
      schemaVersion: 1,
      identity: {
        repositoryId: 'owner/client-app',
        project: 'client-app',
        productName: 'Client App',
      },
      presentation: { version: 1, asset: 'docs/brand/avatar.png' },
    };
    const parsedClient = PassportSchema.parse(minimalClientPassport);
    expect(PassportCatalogSchema.safeParse(minimalClientPassport).success).toBe(true);
    expect(
      conflictingPairedSources([
        paired('owner/client-app-dev', 'owner/client-app', 'client-source'),
        parsedClient,
      ]),
    ).toEqual([]);

    /* Real devkit-quality check passes cleanly with zero findings on a DevKit-managed client repo omitting identity.policy. */
    const root = await tempRoot('minimal-client-passport-');
    await writeFile(
      path.join(root, '.passport.json'),
      JSON.stringify(
        {
          ...minimalClientPassport,
          layout: { backlogRoots: [] },
          rules: { noBiomeProfile: 'a fixture', scan: { roots: ['src'] } },
        },
        null,
        2,
      ),
    );
    await mkdir(path.join(root, 'docs/brand'), { recursive: true });
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(
      path.join(root, 'docs/brand/avatar.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    await writeFile(path.join(root, 'docs/README.md'), '# Client docs\n');
    await writeFile(path.join(root, 'src/ready.txt'), 'ready\n');
    const cli = path.resolve(import.meta.dir, '../src/semantic-cli.ts');
    const check = await runProcess([process.execPath, cli, 'check'], root);
    expect(check.exitCode, `${check.stdout}\n${check.stderr}`).toBe(0);
    expect(check.stderr).not.toContain('warning');
  });

  test('catalog preserves one-release migration window for legacy identity.policy client-source with client-source pairedRepos while strict schema rejects both', () => {
    const legacyWithClientPair = {
      schemaVersion: 1,
      identity: {
        repositoryId: 'owner/client-app',
        project: 'client-app',
        policy: 'client-source',
      },
      pairedRepos: [
        {
          repositoryId: 'owner/client-portal',
          relation: 'product-companion',
          policy: 'client-source',
        },
      ],
    };

    /* Own repository reading refuses both identity.policy client-source and client-source pairedRepos. */
    const strictParse = PassportSchema.safeParse(legacyWithClientPair);
    expect(strictParse.success).toBe(false);
    if (!strictParse.success) {
      expect(strictParse.error.issues.map((issue) => issue.path)).toEqual([
        ['pairedRepos', 0, 'policy'],
        ['identity', 'policy'],
      ]);
    }

    /* Catalog migration window accepts legacy client-source passports naming client-source peers. */
    expect(PassportCatalogSchema.safeParse(legacyWithClientPair).success).toBe(true);

    /* Negative controls: catalog still refuses own-private / private-workspace pairs on legacy client-source passports, and refuses client-source pairs when identity.policy is omitted or public-source. */
    for (const candidate of [
      {
        ...legacyWithClientPair,
        pairedRepos: [
          {
            repositoryId: 'owner/client-app-dev',
            relation: 'product-companion',
            policy: 'own-private',
          },
        ],
      },
      {
        ...legacyWithClientPair,
        pairedRepos: [
          {
            repositoryId: 'owner/client-app-dev',
            relation: 'private-workspace',
          },
        ],
      },
      {
        schemaVersion: 1,
        identity: { repositoryId: 'owner/client-app', project: 'client-app' },
        pairedRepos: legacyWithClientPair.pairedRepos,
      },
      {
        schemaVersion: 1,
        identity: {
          repositoryId: 'owner/client-app',
          project: 'client-app',
          policy: 'public-source',
        },
        pairedRepos: legacyWithClientPair.pairedRepos,
      },
    ]) {
      expect(PassportSchema.safeParse(candidate).success).toBe(false);
      expect(PassportCatalogSchema.safeParse(candidate).success).toBe(false);
    }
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
