import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcessSync } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPassport } from '../src/passport.ts';
import { migratePassport } from '../src/passport-migration.ts';

const tempRoot = temporaryRoots();

async function repository(rules: object): Promise<string> {
  const root = await tempRoot('devkit-passport-deferrals-');
  requireProcessSync(['git', 'init', '-b', 'main'], root);
  await writeFile(
    path.join(root, '.passport.json'),
    `${JSON.stringify(
      { schemaVersion: 1, identity: { repositoryId: 'owner/fixture' }, rules },
      null,
      2,
    )}\n`,
  );
  return root;
}

test('a declaration still carrying rules.adoption is an unrecognised key, which no migration of this release rewrites', async () => {
  const root = await repository({ biomeProfile: 'strict', adoption: {} });
  await expect(readPassport(root)).rejects.toThrow('Unrecognized key: "adoption"');
  /* The control: the same declaration without it reads. */
  const clean = await repository({ biomeProfile: 'strict' });
  expect((await readPassport(clean))?.rules?.biomeProfile).toBe('strict');
});

test('a declaration without rules.adoption is left alone', async () => {
  const root = await repository({ biomeProfile: 'strict' });
  expect(migratePassport({ root, write: true })).toMatchObject({
    status: 'already-migrated',
  });
});
