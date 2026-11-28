import { expect, test } from 'bun:test';
import { renameSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { sha256Hex } from '../src/canonical-json.ts';
import { fileSha256 } from '../src/file-sha256.ts';

const tempRoot = temporaryRoots();

/** The stream checks its real signal after the first chunk, while the descriptor is still held. */
function duringHash(action: () => void): AbortSignal {
  const { signal } = new AbortController();
  const check = signal.throwIfAborted.bind(signal);
  let checks = 0;
  signal.throwIfAborted = () => {
    check();
    checks += 1;
    if (checks === 3) action();
  };
  return signal;
}

test('an archive digest belongs to the name after an atomic replacement', async () => {
  const root = await tempRoot('archive-digest-');
  const target = path.join(root, 'package.tgz');
  const incoming = path.join(root, 'incoming');
  const original = 'first';
  for (const replacement of [original, 'other']) {
    writeFileSync(target, original);
    writeFileSync(incoming, replacement);
    const signal = duringHash(() => renameSync(incoming, target));
    expect(await fileSha256(target, { signal, currentPath: true })).toBe(
      sha256Hex(replacement),
    );
  }

  const inPlace = duringHash(() => {
    writeFileSync(target, original);
    utimesSync(target, 1, 1);
  });
  await expect(
    fileSha256(target, { signal: inPlace, currentPath: true }),
  ).rejects.toThrow('File changed while hashing');
});
