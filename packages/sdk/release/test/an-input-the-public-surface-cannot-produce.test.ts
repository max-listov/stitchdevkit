import { describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
/*
 * Imported from the published entry on purpose, not from the modules behind it.
 * The defect this file exists for is not a wrong value: `createProductionRuntimeManifest`
 * is exported and requires `placements`, while the reader that produces them and the
 * type that names them were not. A consumer could compile every line of its own code
 * and still have no way to answer a required question about its own passport. Reading
 * the modules directly would have proved nothing, because the modules were always there.
 */
import {
  type createProductionRuntimeManifest,
  readReleasePlacements,
} from '../src/index.ts';
import {
  type DeclaredPlacement,
  placementsFromPassport,
} from '../src/release/passport-read.ts';

const tempRoot = temporaryRoots();

async function passport(content: unknown): Promise<string> {
  const root = await tempRoot('devkit-declared-placements-');
  await writeFile(path.join(root, '.passport.json'), `${JSON.stringify(content)}\n`);
  return root;
}

describe('a required input the public surface can produce', () => {
  test('placements are read from the passport through the published entry', async () => {
    const root = await passport({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture', policy: 'own-private' },
      domain: {
        sites: [
          {
            domain: 'api.fixture.test',
            environment: 'production',
            target: 'api',
            port: 3100,
          },
          { domain: 'alias.fixture.test', environment: 'production' },
        ],
      },
    });
    const placements: readonly DeclaredPlacement[] = readReleasePlacements(root);
    /* The name-only site is a complete declaration and carries no placement. */
    expect(placements).toEqual([
      {
        domain: 'api.fixture.test',
        environment: 'production',
        target: 'api',
        port: 3100,
      },
    ]);
  });

  test('a passport that declares no site answers with none, not with a refusal', async () => {
    const root = await passport({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture', policy: 'own-private' },
    });
    expect(readReleasePlacements(root)).toEqual([]);
    /*
     * The value the reader produces is the value the published function requires,
     * checked where the requirement lives rather than by re-describing it: this
     * annotation fails to compile the moment the two sides stop agreeing, and it
     * could not be written at all while the reader and its type were private.
     */
    const accepted: Parameters<typeof createProductionRuntimeManifest>[0]['placements'] =
      readReleasePlacements(root);
    expect(accepted).toEqual([]);
  });

  test('the same answer is available from bytes somebody else already read', async () => {
    const written = {
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture', policy: 'own-private' },
      domain: {
        sites: [
          {
            domain: 'web.fixture.test',
            environment: 'production',
            target: 'web',
            port: 3200,
          },
        ],
      },
    };
    const root = await passport(written);
    expect(placementsFromPassport(written, '<memory>')).toEqual(
      readReleasePlacements(root),
    );
  });

  test('a half-declared site is refused by name rather than dropped in silence', async () => {
    const root = await passport({
      schemaVersion: 1,
      identity: { repositoryId: 'owner/fixture', policy: 'own-private' },
      domain: {
        sites: [{ domain: 'broken.fixture.test', environment: 'production', port: 3061 }],
      },
    });
    expect(() => readReleasePlacements(root)).toThrow(/broken\.fixture\.test|placement/);
  });
});
