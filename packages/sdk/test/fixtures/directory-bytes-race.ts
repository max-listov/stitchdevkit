import { mock } from 'bun:test';
import nativeSync from 'node:fs';
import native from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const readdirSync = nativeSync.readdirSync;
// Run by a plain `bun` process, not a test runner: the script removes its own directory.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const root = await tempRoot('directory-bytes-race-');
const inside = path.join(root, 'inside');
const queued = path.join(inside, 'queued');
const outside = path.join(root, 'outside');
try {
  await native.mkdir(queued, { recursive: true });
  await native.mkdir(outside);
  await native.writeFile(path.join(inside, 'one'), 'abc');
  await native.writeFile(path.join(queued, 'two'), 'defgh');
  await native.writeFile(path.join(outside, 'external'), new Uint8Array(4096));
  let swapped = false;
  mock.module('node:fs', () => ({
    ...nativeSync,
    readdirSync: (...args: Parameters<typeof nativeSync.readdirSync>) => {
      if (args[0] === queued && !swapped) {
        swapped = true;
        nativeSync.renameSync(queued, `${queued}.retained`);
        nativeSync.symlinkSync(outside, queued);
      }
      return readdirSync(...args);
    },
  }));
  // biome-ignore lint/plugin: Isolated native race controls require owner initialization after the IO hook.
  const { measureDirectoryBytes } = await import('../../src/directory-bytes.ts');
  let outcome:
    | { status: 'measured'; bytes: number }
    | { status: 'refused'; reason: string; cause: string };
  try {
    outcome = {
      status: 'measured',
      bytes: await measureDirectoryBytes(inside, {
        mode: Bun.argv[2] === 'live' ? 'live' : 'stable',
      }),
    };
  } catch (error) {
    outcome = {
      status: 'refused',
      reason: error instanceof Error ? error.message : 'unknown',
      cause:
        error instanceof Error && error.cause instanceof Error
          ? error.cause.message
          : 'unknown',
    };
  }
  console.log(
    JSON.stringify({
      outcome,
      swapped,
      linked: (await native.lstat(queued)).isSymbolicLink(),
    }),
  );
} finally {
  await tempRoot.removeAll();
}
