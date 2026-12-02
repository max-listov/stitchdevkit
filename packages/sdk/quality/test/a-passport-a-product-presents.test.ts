import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { DEVKIT_REPOSITORY } from '../../src/consumer-update/fetch.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { readPassport } from '../src/passport.ts';
import { PASSPORT_FILE } from '../src/passport-schema.ts';

const LEGACY_FILE = '.repository.json';

const tempRoot = temporaryRoots();

/* A real declaration, with the sections the passport contract holds. */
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
  const root = await tempRoot('passport-refusal-');
  for (const [name, content] of Object.entries(files))
    await writeFile(path.join(root, name), content);
  return root;
}

/**
 * The document is the passport now, and superseded names are refused by name rather than
 * silently falling back to defaults.
 */
describe('a passport, and the name it replaces', () => {
  test('the legacy name alone is refused instead of falling back to defaults', async () => {
    const root = await checkout({ [LEGACY_FILE]: declaration });

    await expect(readPassport(root)).rejects.toThrow(
      /\.repository\.json[\s\S]*no longer read[\s\S]*\.passport\.json/,
    );
  });

  test('this repository states itself in a passport, and keeps no copy under the old name', async () => {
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
