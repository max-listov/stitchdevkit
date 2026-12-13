import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
} from '../release/test/fixtures/node-update-origin.ts';
import { prepareConsumerUpdateTarget } from '../src/consumer-update/owner-launch.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';

const temp = temporaryRoots();

test('a real consumer without an independently approved machine origin creates no update state', async () => {
  const root = await temp('consumer-owner-target-unapproved-');
  const machine = await temp('consumer-owner-target-machine-');
  await expect(
    prepareConsumerUpdateTarget(
      { root },
      { profileInput: { platform: 'linux', targetRoot: machine } },
    ),
  ).rejects.toThrow('independently approved signed origin profile');
  expect(await readdir(root)).toEqual([]);
  expect(await readdir(machine)).toEqual([]);
});

test('a signed target refuses a receipt of an earlier layout, naming no release that cannot read it, without replacing the receipt', async () => {
  const node = await createUpdateNode(null);
  await offerUpdateRelease({ ...node, version: '9.0.1' });
  await bindUpdateNode(node);
  const root = await temp('consumer-owner-target-legacy-');
  await mkdir(path.join(root, '.devkit'));
  const receipt = path.join(root, '.devkit/dependencies.json');
  const before = JSON.stringify({
    schemaVersion: 5,
    suiteManifest: 'vendor/stitchdevkit/stitchdevkit-0.110.0.manifest.json',
    dependencies: {},
  });
  await writeFile(receipt, before);
  const refusal = prepareConsumerUpdateTarget(
    { root },
    { profileInput: { platform: 'linux', targetRoot: node.targetRoot } },
  );
  await expect(refusal).rejects.toThrow('consumer-update-source-too-old');
  await expect(refusal).rejects.toThrow('before schema 6');
  await expect(refusal).rejects.not.toThrow(`${MINIMUM_CONSUMER_RELEASE} first`);
  expect(await readFile(receipt, 'utf8')).toBe(before);
  expect(await readdir(root)).toEqual(['.devkit']);
  expect(await readdir(path.join(root, '.devkit'))).toEqual(['dependencies.json']);
});

test('an approved older target cannot silently downgrade an adopted consumer', async () => {
  const node = await createUpdateNode(null);
  await offerUpdateRelease({ ...node, version: '9.0.1' });
  await bindUpdateNode(node);
  const root = await temp('consumer-owner-target-downgrade-');
  await mkdir(path.join(root, '.devkit'));
  const receipt = path.join(root, '.devkit/dependencies.json');
  const before = JSON.stringify({
    schemaVersion: 6,
    release: { version: '10.0.0' },
    archive: '.devkit/archives/stitchdevkit-10.0.0.tgz',
    packageFiles: ['package.json'],
  });
  await writeFile(receipt, before);
  await expect(
    prepareConsumerUpdateTarget(
      { root },
      { profileInput: { platform: 'linux', targetRoot: node.targetRoot } },
    ),
  ).rejects.toThrow('downgrade');
  expect(await readFile(receipt, 'utf8')).toBe(before);
  expect(await readdir(path.join(root, '.devkit'))).toEqual(['dependencies.json']);
});

test('a version asked for below the installed one is named apart from what the channel offers', async () => {
  const node = await createUpdateNode(null);
  await offerUpdateRelease({ ...node, version: '9.0.1' });
  await offerUpdateRelease({ ...node, version: '11.0.0' });
  await bindUpdateNode(node);
  const root = await temp('consumer-owner-target-asked-');
  await mkdir(path.join(root, '.devkit'));
  await writeFile(
    path.join(root, '.devkit/dependencies.json'),
    JSON.stringify({
      schemaVersion: 6,
      release: { version: '10.0.0' },
      archive: '.devkit/archives/stitchdevkit-10.0.0.tgz',
      packageFiles: ['package.json'],
    }),
  );
  await expect(
    prepareConsumerUpdateTarget(
      { root, version: '9.0.1' },
      { profileInput: { platform: 'linux', targetRoot: node.targetRoot } },
    ),
  ).rejects.toThrow(
    'downgrade-refused: installed 10.0.0, you asked for 9.0.1, which is older. The signed stable channel offers 11.0.0.',
  );
});
