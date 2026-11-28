import { describe, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { overranCommandBound } from 'stitchdevkit';
import { absentPath, temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { checkReaderCatalog } from '../src/host-apps/reader-catalog-check.ts';

const CHATTY_BYTES = 100_000;
const temporaryRoot = temporaryRoots();

async function reader(script: string): Promise<string> {
  const root = await temporaryRoot('reader-catalog-');
  const executable = path.join(root, 'reader');
  await writeFile(executable, `#!/bin/sh\n${script}\n`);
  await chmod(executable, 0o755);
  return executable;
}

const caught = (action: Promise<unknown>) =>
  action.then(
    () => null,
    (error) => error,
  );

describe('the candidate reader catalog check', () => {
  test('a reader that answers loudly past the output bound is incompatible, with the bound as the cause', async () => {
    const executable = await reader(`head -c ${CHATTY_BYTES} /dev/zero | tr '\\0' x`);
    const failure = await caught(checkReaderCatalog(executable, '/catalog.json'));
    if (!(failure instanceof Error)) throw new Error('the check passed');
    expect(failure.message).toBe('installed-reader-catalog-incompatible');
    expect(overranCommandBound(failure.cause, 'output-budget')).toBe(true);
  });

  test('a reader that exits cleanly passes, and a failing exit is incompatible', async () => {
    await checkReaderCatalog(await reader('exit 0'), '/catalog.json');
    await expect(
      checkReaderCatalog(await reader('exit 3'), '/catalog.json'),
    ).rejects.toThrow('installed-reader-catalog-incompatible');
  });

  test('a reader that cannot start propagates its own failure', async () => {
    const failure = await caught(
      checkReaderCatalog(
        absentPath(await temporaryRoot('reader-absent-'), 'reader'),
        '/catalog.json',
      ),
    );
    if (!(failure instanceof Error)) throw new Error('the check passed');
    expect(failure.message).not.toBe('installed-reader-catalog-incompatible');
  });
});
