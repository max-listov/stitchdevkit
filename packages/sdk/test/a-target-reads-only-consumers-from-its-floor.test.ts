import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';
import { releaseAfterMinimum, releaseBeforeMinimum } from './fixtures/suite-fixture.ts';

const { prepared, launch } = nativeOwnerHarness();

/** The release the receipt names; the target's reader calls it too old, which is the point. */
async function receiptVersion(consumerRoot: string) {
  const receipt = z
    .object({ release: z.object({ version: z.string() }) })
    .parse(
      JSON.parse(
        await readFile(path.join(consumerRoot, '.devkit/dependencies.json'), 'utf8'),
      ),
    );
  return receipt.release.version;
}

async function treeOf(consumerRoot: string) {
  return {
    package: await readFile(path.join(consumerRoot, 'package.json'), 'utf8'),
    receipt: await readFile(path.join(consumerRoot, '.devkit/dependencies.json'), 'utf8'),
    entries: (await readdir(consumerRoot)).sort(),
  };
}

/*
 * The refusals below are the controller's, so no worker is started and no owner state is written:
 * the machine's state directory still holds only what the installer put there.
 */
async function refusedBeforeAnyLaunch(
  options: Parameters<typeof prepared>[0],
  words: string,
) {
  const fixture = await prepared(options);
  const before = await treeOf(fixture.consumerRoot);
  const owned = (await readdir(fixture.stateRoot)).sort();
  await expect(launch(fixture, options)).rejects.toThrow(words);
  expect(await treeOf(fixture.consumerRoot)).toEqual(before);
  expect((await readdir(fixture.stateRoot)).sort()).toEqual(owned);
  return fixture;
}

test('a release that declares its reader refuses a consumer below its floor once its manifest is read, before any launch is written', async () => {
  const fixture = await refusedBeforeAnyLaunch(
    { installedVersion: releaseBeforeMinimum() },
    `devkit consumer-update . --version ${MINIMUM_CONSUMER_RELEASE}`,
  );
  expect(await receiptVersion(fixture.consumerRoot)).toBe(releaseBeforeMinimum());
}, 180_000);

test('a release that declares nothing has no protocol and is refused before any launch', async () => {
  await refusedBeforeAnyLaunch(
    {
      installedVersion: MINIMUM_CONSUMER_RELEASE,
      target: { version: releaseAfterMinimum(1), declaration: null },
    },
    'consumer-update-target-protocol-unsupported',
  );
}, 180_000);
