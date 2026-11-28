import { describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readPassport } from '../src/passport.ts';
import { PASSPORT_FILE } from '../src/passport-schema.ts';

const tempRoot = temporaryRoots();

/*
 * A repository with no passport is a repository that declared nothing, and its checks run
 * with their defaults. A passport that is there and cannot be read declared something, and
 * running the same defaults over it drops every setting the owner wrote — so the read raises
 * with the operating system's own error instead of answering "no passport".
 */
describe('a passport that cannot be read', () => {
  test('a repository without one has none', async () => {
    const root = await tempRoot('passport-absent-');
    expect(await readPassport(root)).toBeNull();
  });

  test('a directory where the passport belongs raises, and is not "no passport"', async () => {
    const root = await tempRoot('passport-unreadable-');
    await mkdir(path.join(root, PASSPORT_FILE));
    await expect(readPassport(root)).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
