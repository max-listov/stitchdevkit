import { expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  bindUpdateNode,
  createUpdateNode,
  offerUpdateRelease,
} from '../release/test/fixtures/node-update-origin.ts';
import { prepareConsumerUpdateTarget } from '../src/consumer-update/owner-launch.ts';
import { runScratchRoot } from '../src/run-scratch-root.ts';

const temp = temporaryRoots();

/*
 * The archives of the fake origin hold text, not a package. A refusal that names the consumer
 * or the target therefore proves it was reached before anything was fetched or extracted:
 * had the launcher fetched first, the error would be the archive's.
 */
async function machineOffering(...versions: string[]) {
  const node = await createUpdateNode(null);
  for (const version of versions) await offerUpdateRelease({ ...node, version });
  await bindUpdateNode(node);
  const context: NonNullable<Parameters<typeof prepareConsumerUpdateTarget>[1]> = {
    profileInput: { platform: 'linux', targetRoot: node.targetRoot },
  };
  return context;
}

async function consumerOf(receipt: object | string) {
  const root = await temp('consumer-bridge-refusal-');
  await mkdir(path.join(root, '.devkit'));
  const file = path.join(root, '.devkit/dependencies.json');
  const bytes = typeof receipt === 'string' ? receipt : JSON.stringify(receipt);
  await writeFile(file, bytes);
  return {
    root,
    async untouched() {
      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(await readdir(root)).toEqual(['.devkit']);
      expect(await readdir(path.join(root, '.devkit'))).toEqual(['dependencies.json']);
    },
  };
}

const receiptAt = (version: string) => ({
  schemaVersion: 6,
  release: { version },
  archive: `.devkit/archives/stitchdevkit-${version}.tgz`,
  packageFiles: ['package.json'],
});

test('a consumer that runs 0.227.5 is refused by a later updater before it fetches, with the command that brings it up', async () => {
  const context = await machineOffering('0.236.0');
  const consumer = await consumerOf(receiptAt('0.227.5'));
  const refusal = prepareConsumerUpdateTarget({ root: consumer.root }, context);
  await expect(refusal).rejects.toThrow('consumer-update-source-too-old');
  await expect(refusal).rejects.toThrow('runs 0.227.5');
  await expect(refusal).rejects.toThrow('devkit consumer-update . --version 0.234.0');
  await consumer.untouched();
});

test('the same consumer is not refused for the explicit bridge release, which reads its layout', async () => {
  const context = await machineOffering('0.234.0');
  const consumer = await consumerOf(receiptAt('0.227.5'));
  /* Past the refusal, the fake archive is the first thing that fails. */
  const reached = prepareConsumerUpdateTarget(
    { root: consumer.root, version: '0.234.0' },
    context,
  );
  await expect(reached).rejects.not.toThrow('consumer-update-source-too-old');
  await expect(reached).rejects.not.toThrow('protocol-unsupported');
  await consumer.untouched();
});

test('a target whose archive fails after the suite was fetched leaves no suite directory behind', async () => {
  const context = await machineOffering('0.234.0');
  const consumer = await consumerOf(receiptAt('0.227.5'));
  const suiteDirectories = async () =>
    (await readdir(runScratchRoot()).catch((): string[] => [])).filter((name) =>
      name.startsWith('consumer-suite-'),
    );
  const before = new Set(await suiteDirectories());
  /* The fake archive is text: the suite is fetched and verified, then extraction refuses it. */
  await expect(
    prepareConsumerUpdateTarget({ root: consumer.root, version: '0.234.0' }, context),
  ).rejects.toThrow();
  expect((await suiteDirectories()).filter((name) => !before.has(name))).toEqual([]);
  expect(
    (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith('stitchdevkit-consumer-suite-'),
    ),
  ).toEqual([]);
});

test('a corrupt receipt is refused for the bridge release as for any other, before anything is written', async () => {
  const context = await machineOffering('0.234.0');
  const consumer = await consumerOf('{ not json');
  await expect(
    prepareConsumerUpdateTarget({ root: consumer.root, version: '0.234.0' }, context),
  ).rejects.toThrow('installation corrupt');
  await consumer.untouched();
});

test('the bridge release cannot be used to downgrade a consumer that is already past it', async () => {
  const context = await machineOffering('0.234.0');
  const consumer = await consumerOf(receiptAt('0.238.4'));
  await expect(
    prepareConsumerUpdateTarget({ root: consumer.root, version: '0.234.0' }, context),
  ).rejects.toThrow('downgrade');
  await consumer.untouched();
});

test('a release between the frozen record and the declarations has no owner protocol and is refused before it fetches', async () => {
  const context = await machineOffering('0.234.5');
  const consumer = await consumerOf(receiptAt('0.234.0'));
  const refusal = prepareConsumerUpdateTarget(
    { root: consumer.root, version: '0.234.5' },
    context,
  );
  await expect(refusal).rejects.toThrow('consumer-update-target-protocol-unsupported');
  await consumer.untouched();
});

test('a receipt of an earlier layout is refused for the bridge release too, with no release named that cannot read it', async () => {
  const context = await machineOffering('0.234.0');
  const consumer = await consumerOf({
    schemaVersion: 5,
    suiteManifest: 'vendor/stitchdevkit/stitchdevkit-0.110.0.manifest.json',
    dependencies: {},
  });
  const refusal = prepareConsumerUpdateTarget(
    { root: consumer.root, version: '0.234.0' },
    context,
  );
  await expect(refusal).rejects.toThrow('before schema 6');
  await expect(refusal).rejects.not.toThrow('0.234.0 first');
  await consumer.untouched();
});

test('without an independently approved origin no bridge target is selected at all', async () => {
  const machine = await temp('consumer-bridge-refusal-machine-');
  const consumer = await consumerOf(receiptAt('0.227.5'));
  await expect(
    prepareConsumerUpdateTarget(
      { root: consumer.root, version: '0.234.0' },
      { profileInput: { platform: 'linux', targetRoot: machine } },
    ),
  ).rejects.toThrow('independently approved signed origin profile');
  await consumer.untouched();
  expect(await readdir(machine)).toEqual([]);
});
