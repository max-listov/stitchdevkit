import { expect, test } from 'bun:test';
import { closeSync, openSync } from 'node:fs';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { kernelFlock } from '../src/kernel-flock.ts';

const roots = temporaryRoots();

test('a held lock is false, a descriptor that cannot be asked about throws its errno', async () => {
  const flock = await kernelFlock();
  const file = path.join(await roots('kernel-flock-'), 'lock');
  const holder = openSync(file, 'w');
  const contender = openSync(file, 'r');
  try {
    expect(flock.tryLock(holder, 'exclusive')).toBe(true);
    /* Many asks in a row: the errno read after each refusal is the refusal's own. */
    for (let ask = 0; ask < 2_000; ask++)
      expect(flock.tryLock(contender, 'shared')).toBe(false);
    flock.unlock(holder);
    expect(flock.tryLock(contender, 'shared')).toBe(true);
  } finally {
    closeSync(holder);
    closeSync(contender);
  }
  /* A descriptor number far past any open one: no file of this process can hold it. */
  expect(() => flock.tryLock(2 ** 30, 'exclusive')).toThrow(
    'kernel-file-lock-failed: EBADF (errno 9)',
  );
});
