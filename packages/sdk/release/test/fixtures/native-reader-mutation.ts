import { expect, mock } from 'bun:test';
import native from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';

// Run by a plain `bun` process, not a test runner: the script removes its own directory.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });
const root = await tempRoot('devkit-native-reader-race-');
const file = path.join(root, 'phase.json');
const originalOpen = native.open;
let mode:
  | 'stable'
  | 'atomic-once'
  | 'atomic-before-stat'
  | 'continuous-before-stat'
  | 'hardlink-before-stat'
  | 'continuous' = 'stable';
let mutations = 0;
let reads = 0;
mock.module('node:fs/promises', () => ({
  ...native,
  open: async (...args: Parameters<typeof native.open>) => {
    const handle = await originalOpen(...args);
    if (args[0] !== file) return handle;
    reads++;
    if (
      (mode === 'atomic-before-stat' && mutations === 0) ||
      mode === 'continuous-before-stat'
    ) {
      mutations++;
      await native.writeFile(`${file}.next`, '"accepted"');
      await native.rename(`${file}.next`, file);
    } else if (mode === 'hardlink-before-stat' && mutations === 0) {
      mutations++;
      await native.link(file, `${file}.link`);
    }
    let descriptorMutated = false;
    return new Proxy(handle, {
      get(object, key) {
        const value = Reflect.get(object, key, object);
        if (key === 'read' || key === 'readFile')
          return async (...input: unknown[]) => {
            const result = await Reflect.apply(value, object, input);
            if (mode === 'atomic-once' && mutations === 0) {
              mutations++;
              await native.writeFile(`${file}.next`, '"accepted"');
              await native.rename(`${file}.next`, file);
            } else if (mode === 'continuous' && !descriptorMutated) {
              descriptorMutated = true;
              mutations++;
              await native.writeFile(file, mutations % 2 ? '"engine"' : '"starting"');
            }
            return result;
          };
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
  },
}));
try {
  // biome-ignore lint/plugin: Mutation controls initialize the owner after the isolated native descriptor hook.
  const { readLauncherPhase } = await import(
    '../../src/artifact/launcher-evidence-storage.ts'
  );
  await native.writeFile(file, '"starting"');
  expect(await readLauncherPhase(root)).toBe('starting');
  mode = 'atomic-once';
  reads = 0;
  expect(await readLauncherPhase(root)).toBe('accepted');
  expect(mutations).toBe(1);
  expect(reads).toBe(2);
  mode = 'atomic-before-stat';
  mutations = 0;
  reads = 0;
  await native.writeFile(file, 'invalid-json');
  expect(await readLauncherPhase(root)).toBe('accepted');
  expect(mutations).toBe(1);
  expect(reads).toBe(2);
  mode = 'continuous-before-stat';
  mutations = 0;
  reads = 0;
  await expect(readLauncherPhase(root)).rejects.toMatchObject({ code: 'FILE_CHANGED' });
  expect(mutations).toBe(3);
  expect(reads).toBe(3);
  mode = 'hardlink-before-stat';
  mutations = 0;
  reads = 0;
  await expect(readLauncherPhase(root)).rejects.toMatchObject({
    code: 'FILE_UNSAFE_LINK',
  });
  expect(mutations).toBe(1);
  expect(reads).toBe(1);
  await native.rm(`${file}.link`);
  mode = 'continuous';
  mutations = 0;
  reads = 0;
  await expect(readLauncherPhase(root)).rejects.toMatchObject({ code: 'FILE_CHANGED' });
  expect(mutations).toBe(3);
  expect(reads).toBe(3);
  mode = 'stable';
  reads = 0;
  await native.writeFile(file, 'invalid-json');
  await expect(readLauncherPhase(root)).rejects.toThrow();
  expect(reads).toBe(1);
  console.log(
    JSON.stringify({
      atomicPublicationRetried: true,
      continuousMutationRefused: true,
      corruptionRefused: true,
    }),
  );
} finally {
  await tempRoot.removeAll();
}
