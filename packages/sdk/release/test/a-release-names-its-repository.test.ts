import { expect, test } from 'bun:test';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PASSPORT_FILE,
  PassportSchema,
  RENAMED_PASSPORT_FILES,
  readPassport,
} from 'stitchdevkit/quality/passport';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import {
  RELEASE_PASSPORT_FILE,
  readReleasePassportFacts,
} from '../src/release/passport-read.ts';

const tempRoot = temporaryRoots();

const releaseRepositoryId = (root: string) => readReleasePassportFacts(root).repositoryId;

/**
 * The owner's answer, demanded rather than optional-chained: a `null` declaration
 * would make both sides of the comparison say nothing and the assertion pass on
 * two absences.
 */
async function ownerRepositoryId(root: string): Promise<string> {
  const declaration = await readPassport(root);
  if (!declaration) throw new Error(`no declaration read at ${root}`);
  return declaration.identity.repositoryId;
}

/**
 * The two readers of one document, held to the same answer by a gate.
 *
 * The declaration and its schema belong to Quality; this package reads one field
 * of it, because importing Quality from here puts it on every node — the node
 * multicall binary compiles from this engine, and the rollout refused exactly
 * that. A second reader of one file is a drift waiting to happen, so it is not
 * left to care: both read the same bytes here, and this fails the moment the
 * field moves.
 *
 * Quality's reader is the one that can be wrong about this in an interesting way:
 * it validates the whole document, so a declaration it accepts and this rejects
 * would mean a release refused over something no owner of the file considers
 * broken.
 */
test('the release reads the same repository key the declaration owner reads', async () => {
  const root = await tempRoot('stitchdevkit-release-declaration-');
  const declaration = PassportSchema.parse({
    schemaVersion: 1,
    identity: { repositoryId: 'owner/named-consumer', policy: 'own-private' },
    layout: { surfaces: [{ path: 'src', classification: 'deliverable' }] },
    rules: { deferred: {} },
  });
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(declaration, null, 2)}\n`,
  );

  expect(releaseRepositoryId(root)).toBe(await ownerRepositoryId(root));
  expect(releaseRepositoryId(root)).toBe('owner/named-consumer');
});

/**
 * And the same on this repository's own declaration, which is the one a person
 * actually edits. A fixture proves the field path; the real file proves nobody
 * has moved it since.
 */
test('this repository is named alike by both readers', async () => {
  const root = path.resolve(devkitPackageRoot, '../..');

  expect(releaseRepositoryId(root)).toBe(await ownerRepositoryId(root));
});

/**
 * The refusals name the file, because the reader of this message is looking for it
 * in a tree they did not prepare.
 */
test('an absent declaration and a keyless one are both refused by file name', async () => {
  const root = await tempRoot('stitchdevkit-release-declaration-');
  expect(() => releaseRepositoryId(root)).toThrow(path.join(root, '.passport.json'));
  expect(() => releaseRepositoryId(root)).toThrow(
    'runtime-manifest-repository-undeclared',
  );

  await writeFile(path.join(root, '.passport.json'), '{"schemaVersion":1}\n');

  expect(() => releaseRepositoryId(root)).toThrow('declares no identity.repositoryId');

  await writeFile(path.join(root, '.passport.json'), '{ "identity": }\n');

  expect(() => releaseRepositoryId(root)).toThrow(
    'runtime-manifest-repository-unreadable',
  );
});

/**
 * Both duplicated strings, held by the same gate as the field path.
 *
 * The document's name is written twice for the reason above, and its previous name
 * a third time — here, so a release into a tree that has not been renamed yet says
 * so instead of reporting an absent passport beside a present document. Three
 * literals in two packages is exactly the drift this file exists to refuse, so the
 * owner's constants are the authority and this reads them.
 */
test('the release names the passport, and its previous name, as the owner does', async () => {
  expect(RELEASE_PASSPORT_FILE).toBe(PASSPORT_FILE);

  const root = await tempRoot('stitchdevkit-release-renamed-');
  for (const legacy of RENAMED_PASSPORT_FILES) {
    await writeFile(
      path.join(root, legacy),
      '{"schemaVersion":1,"identity":{"repositoryId":"owner/repo"}}\n',
    );

    /* Named, with the command, rather than reported as an absence. */
    expect(() => releaseRepositoryId(root)).toThrow(path.join(root, legacy));
    expect(() => releaseRepositoryId(root)).toThrow('devkit-quality passport --migrate');
    /* And still refused: the old name is never read, only named. */
    expect(() => releaseRepositoryId(root)).toThrow(
      'runtime-manifest-repository-undeclared',
    );

    await rm(path.join(root, legacy));
  }
});
