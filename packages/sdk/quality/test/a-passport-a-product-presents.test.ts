import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEVKIT_REPOSITORY } from '../../src/consumer-update/fetch.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { readPassport } from '../src/passport.ts';
import {
  describePassportMigration,
  migratePassport,
  PassportMigrationRefusal,
} from '../src/passport-migration.ts';
import { PASSPORT_FILE } from '../src/passport-schema.ts';

const LEGACY_FILE = '.repository.json';

const tempRoot = temporaryRoots();

/* A real declaration, with the sections the rename must carry across untouched. */
const declaration = JSON.stringify(
  {
    schemaVersion: 1,
    identity: {
      repositoryId: 'owner/repo',
      project: 'thing',
      productName: 'The Thing',
      policy: 'public-source',
    },
    domain: {
      sites: [
        { domain: 'thing.example', environment: 'production' },
        { domain: 'dev.thing.example', environment: 'development' },
      ],
    },
  },
  null,
  2,
);

async function checkout(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('passport-migration-');
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(root, name), content);
  return root;
}

const sha = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * The document is the passport now, and the name it left behind is refused by name.
 *
 * A fleet of around forty repositories cannot be renamed in one commit, so the
 * interesting case is the one in between: a checkout that upgraded the tooling and
 * still carries the old name. Read silently as "this repository declares nothing",
 * it would take every default and report green over rules that had simply stopped
 * being read — which is why the refusal, and why the refusal names the command.
 */
describe('a passport, and the name it replaces', () => {
  test('the legacy name alone is refused, and the refusal names the command that fixes it', async () => {
    const root = await checkout({ [LEGACY_FILE]: declaration });

    await expect(readPassport(root)).rejects.toThrow(
      /\.repository\.json[\s\S]*no longer read[\s\S]*\.passport\.json/,
    );
    await expect(readPassport(root)).rejects.toThrow(/devkit-quality passport --migrate/);
    /*
     * And it says the content stays put: told to redistribute fields that are
     * already where they belong, a reader edits a correct document.
     */
    await expect(readPassport(root)).rejects.toThrow(/Nothing inside it changes/);
  });

  test('the migration renames it, byte for byte, and reads the passport back', async () => {
    const root = await checkout({ [LEGACY_FILE]: declaration });
    const before = sha(path.join(root, LEGACY_FILE));

    const migration = migratePassport({ root, write: true });

    expect(migration.status).toBe('migrated');
    expect(existsSync(path.join(root, LEGACY_FILE))).toBe(false);
    expect(sha(path.join(root, PASSPORT_FILE))).toBe(before);
    expect(readFileSync(path.join(root, PASSPORT_FILE), 'utf8')).toBe(declaration);
    /* The repository now reads: identity, product name and both sites survive. */
    const passport = await readPassport(root);
    expect(passport?.identity.productName).toBe('The Thing');
    expect(passport?.domain?.sites?.map((site) => site.environment)).toEqual([
      'production',
      'development',
    ]);
    expect(describePassportMigration(migration, true)).toContain('content unchanged');
  });

  test('without --migrate it says what it would do and touches nothing', async () => {
    const root = await checkout({ [LEGACY_FILE]: declaration });

    const migration = migratePassport({ root, write: false });

    expect(existsSync(path.join(root, LEGACY_FILE))).toBe(true);
    expect(existsSync(path.join(root, PASSPORT_FILE))).toBe(false);
    expect(describePassportMigration(migration, false)).toContain('would rename');
  });

  test('both names present is a person, not a guess', async () => {
    const root = await checkout({
      [LEGACY_FILE]: declaration,
      [PASSPORT_FILE]: declaration.replace('The Thing', 'The Other Thing'),
    });

    expect(() => migratePassport({ root, write: true })).toThrow(
      PassportMigrationRefusal,
    );
    expect(() => migratePassport({ root, write: true })).toThrow(
      /carries both \.passport\.json and \.repository\.json/,
    );
    /* Neither file is touched by the refusal. */
    expect(readFileSync(path.join(root, PASSPORT_FILE), 'utf8')).toContain(
      'The Other Thing',
    );
  });

  test('a checkout already migrated, and one with nothing to migrate, are different answers', async () => {
    const migrated = await checkout({ [PASSPORT_FILE]: declaration });
    const neither = await checkout({});

    expect(migratePassport({ root: migrated, write: true }).status).toBe(
      'already-migrated',
    );
    expect(migratePassport({ root: neither, write: true }).status).toBe('no-passport');
  });

  test('this repository states itself in a passport, and keeps no copy under the old name', async () => {
    /*
     * The gate against a half-finished rename at home: the fleet is told to move,
     * and the first repository that owes the move is this one.
     */
    const root = path.resolve(devkitPackageRoot, '../..');
    expect(existsSync(path.join(root, PASSPORT_FILE))).toBe(true);
    expect(existsSync(path.join(root, LEGACY_FILE))).toBe(false);
    expect((await readPassport(root))?.identity.repositoryId).toBe(DEVKIT_REPOSITORY);
  });
});

/**
 * Two documents about one repository, one of them read.
 *
 * The old names were only looked for when the passport was missing, so a leftover
 * beside a written passport was silently ignored — and the fields it still declared
 * looked declared and were not. Found in this suite's own private workspace, where a
 * passport arrived without the layout section the old file was still carrying.
 */
describe('a repository that states itself twice', () => {
  test('a superseded name beside a passport is refused, naming both', async () => {
    const root = await checkout({
      [PASSPORT_FILE]: declaration,
      'quality.config.json': '{"schemaVersion":1,"rules":{}}',
    });

    await expect(readPassport(root)).rejects.toThrow(/states itself twice/);
    await expect(readPassport(root)).rejects.toThrow(/quality\.config\.json/);
    await expect(readPassport(root)).rejects.toThrow(/Only \.passport\.json is read/);
  });

  test('the passport alone reads, and so does a repository with neither', async () => {
    /* The control: it is the pair that is refused, not the old name's existence. */
    const only = await checkout({ [PASSPORT_FILE]: declaration });
    const neither = await checkout({});

    expect((await readPassport(only))?.identity.repositoryId).toBe('owner/repo');
    expect(await readPassport(neither)).toBeNull();
  });
});
