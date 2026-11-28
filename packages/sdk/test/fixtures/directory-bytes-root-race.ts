import { mock } from 'bun:test';
import nativeSync from 'node:fs';
import native from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const readdirSync = nativeSync.readdirSync;
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const root = await tempRoot('directory-root-race-');
const tree = path.join(root, 'tree');
try {
  await native.mkdir(tree);
  let injected = false;
  mock.module('node:fs', () => ({
    ...nativeSync,
    readdirSync: (...args: Parameters<typeof nativeSync.readdirSync>) => {
      if (args[0] === tree && !injected) {
        injected = true;
        if (Bun.argv[2] === 'replacement') {
          nativeSync.mkdirSync(`${tree}.replacement`);
          nativeSync.renameSync(`${tree}.replacement`, tree);
        } else if (Bun.argv[2] === 'missing') nativeSync.rmdirSync(tree);
        throw Object.assign(new Error('old directory scan unavailable'), {
          code: 'ENOENT',
        });
      }
      return readdirSync(...args);
    },
  }));
  // biome-ignore lint/plugin: Isolated race controls load the measured implementation after the IO hook.
  const { measureDirectoryBytes } = await import('../../src/directory-bytes.ts');
  try {
    console.log(
      JSON.stringify({
        status: 'measured',
        bytes: await measureDirectoryBytes(tree, { mode: 'live' }),
      }),
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        status: 'refused',
        reason: error instanceof Error ? error.message : 'unknown',
        cause:
          error instanceof Error && error.cause instanceof Error
            ? 'code' in error.cause
              ? error.cause.code
              : error.cause.message
            : 'unknown',
        injected,
      }),
    );
  }
} finally {
  await tempRoot.removeAll();
}
