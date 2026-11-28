import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeSupplyPackage } from '../../../test/fixtures/supply-package.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { assertConsumerUpdaterEntrypoint } from '../src/consumer-update/owner-launch.ts';
import { consumerProcessInstance } from '../src/consumer-update/owner-native.ts';
import { consumerUpdaterRuntimeDigest } from '../src/consumer-update/updater-runtime-digest.ts';
import { PACKED_UPDATER_BIN } from '../src/package-supply-contract.ts';
import { launchIntent } from './fixtures/consumer-owner-records.ts';

const temp = temporaryRoots();
async function updater() {
  const consumerRoot = await temp('consumer-entrypoint-control-');
  const updaterRoot = path.join(consumerRoot, 'runtime');
  // A runtime as the packer writes it: the supply a package declares, and its self-contained updater.
  await writeSupplyPackage({
    directory: updaterRoot,
    version: '0.0.1',
    files: { 'src/index.js': 'export const revision = 1;\n' },
    updater: 'export const revision = 1;',
  });
  const updaterPath = path.join(updaterRoot, PACKED_UPDATER_BIN);
  const worker = await consumerProcessInstance(process.pid);
  const intent = {
    ...launchIntent({ consumerRoot, createdAt: Date.now() }, worker),
    updaterRoot,
    updaterPath,
    updaterDigest: await consumerUpdaterRuntimeDigest(updaterRoot),
  };
  return { intent };
}

test('the actual declared entrypoint agrees with the complete runtime byte digest', async () => {
  const { intent } = await updater();
  await expect(assertConsumerUpdaterEntrypoint(intent)).resolves.toBeUndefined();
});

test('a declared different executable cannot inherit a verified runtime entrypoint', async () => {
  const { intent } = await updater();
  const other = path.join(intent.updaterRoot, 'src/other.js');
  await writeFile(other, 'export const other = true;');
  // The intent names a file the package does not declare as its updater, with a digest of the whole tree.
  await expect(
    assertConsumerUpdaterEntrypoint({
      ...intent,
      updaterPath: other,
      updaterDigest: await consumerUpdaterRuntimeDigest(intent.updaterRoot),
    }),
  ).rejects.toThrow('exact declared entrypoint or runtime digest');
  // A manifest that declares another executable as its updater is not the supply the digest covers.
  await writeFile(
    path.join(intent.updaterRoot, 'package.json'),
    JSON.stringify({ entrypoints: { update: 'src/other.js' } }),
  );
  await expect(
    assertConsumerUpdaterEntrypoint({ ...intent, updaterPath: other }),
  ).rejects.toThrow('devkit-package-supply-');
});

test('even a matching declared path outside the runtime root is refused', async () => {
  const { intent } = await updater();
  const outside = path.resolve(intent.updaterRoot, '../outside.js');
  await writeFile(outside, 'export const outside = true;');
  await writeFile(
    path.join(intent.updaterRoot, 'package.json'),
    JSON.stringify({ entrypoints: { update: '../outside.js' } }),
  );
  await expect(
    assertConsumerUpdaterEntrypoint({ ...intent, updaterPath: outside }),
  ).rejects.toThrow('exact declared entrypoint or runtime digest');
});

test('rewritten executable bytes cannot use the digest captured before the change', async () => {
  const { intent } = await updater();
  await writeFile(intent.updaterPath, 'export const revision = 2;');
  await expect(assertConsumerUpdaterEntrypoint(intent)).rejects.toThrow(
    'exact declared entrypoint or runtime digest',
  );
});
