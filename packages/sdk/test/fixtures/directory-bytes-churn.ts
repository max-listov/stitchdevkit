import { mock } from 'bun:test';
import nativeSync from 'node:fs';
import native from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const scenario = Bun.argv[2];
// Run by a plain `bun` process, not a test runner: the script removes its own directory.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const root = await tempRoot('directory-bytes-churn-');
const volatile = path.join(root, 'volatile');
const readdirSync = nativeSync.readdirSync;
const lstatSync = nativeSync.lstatSync;
let changed = false;
let probes = 0;
try {
  await native.writeFile(path.join(root, 'kept'), '12345');
  if (scenario === 'rmdir' || scenario === 'unreadable-directory') {
    await native.mkdir(volatile);
    await native.writeFile(path.join(volatile, 'payload'), Buffer.alloc(2048));
  } else await native.writeFile(volatile, 'removed bytes');
  mock.module('node:fs', () => ({
    ...nativeSync,
    readdirSync: (...args: Parameters<typeof nativeSync.readdirSync>) => {
      if (scenario === 'unreadable-directory' && args[0] === volatile)
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      const entries = readdirSync(...args);
      if (!changed && args[0] === (scenario === 'rmdir' ? volatile : root)) {
        changed = true;
        if (scenario === 'unlink' || scenario === 'rmdir')
          nativeSync.rmSync(volatile, { recursive: true });
      }
      return entries;
    },
    lstatSync: (...args: Parameters<typeof nativeSync.lstatSync>) => {
      if (
        args[0] === volatile &&
        scenario !== 'unlink' &&
        scenario !== 'rmdir' &&
        scenario !== 'unreadable-directory'
      ) {
        probes++;
        const code =
          scenario === 'retry-eacces' && probes === 1
            ? 'ENOENT'
            : scenario === 'eio'
              ? 'EIO'
              : 'EACCES';
        throw Object.assign(new Error(code), { code });
      }
      return lstatSync(...args);
    },
  }));
  // biome-ignore lint/plugin: An isolated process installs its deterministic filesystem race before importing the owner.
  const { measureDirectoryBytes } = await import('../../src/directory-bytes.ts');
  try {
    console.log(
      JSON.stringify({
        status: 'measured',
        bytes: await measureDirectoryBytes(root, {
          mode: Bun.argv[3] === 'stable' ? 'stable' : 'live',
        }),
        changed,
      }),
    );
  } catch (error) {
    console.log(
      JSON.stringify({
        status: 'refused',
        reason: error instanceof Error ? error.message : String(error),
        cause:
          error instanceof Error && error.cause instanceof Error && 'code' in error.cause
            ? error.cause.code
            : null,
        changed,
      }),
    );
  }
} finally {
  await tempRoot.removeAll();
}
