import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { ConsumerUpdateAdmissionResponseSchema } from '../src/consumer-update/owner-contract.ts';
import { nativeOwnerHarness } from './fixtures/consumer-owner-harness.ts';
import { Frozen0234AdmissionResponseSchema } from './fixtures/frozen-owner-reader-0-234-0.ts';

const { prepared, running, launch } = nativeOwnerHarness();

/** A consumer that cannot be moved by the current updater, and the release whose updater reads it. */
const BRIDGE: Parameters<typeof running>[0] = {
  installedVersion: '0.227.5',
  requestVersion: '0.234.0',
  target: { version: '0.234.0', declaration: null, worker: 'admission' },
};

/** The release the receipt names; the current reader would call it too old, which is the point. */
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

test('the current controller moves a consumer of 0.227.5 through the worker of 0.234.0, which reads the proof written for it', async () => {
  const input = await running(BRIDGE);
  expect(await receiptVersion(input.consumerRoot)).toBe('0.227.5');
  expect(input.ready.lease.launch.suite.version).toBe('0.234.0');
  const completed = await input.finish('admit');
  expect(completed.stderr).not.toContain('refused');
  expect(completed.code).toBe(0);
  expect(completed.terminalPhase).toBe('completed');
  expect(await readFile(path.join(input.consumerRoot, 'owner-admitted'), 'utf8')).toBe(
    '0.234.0',
  );
  /* The bytes the worker read are the ones the strict reader of 0.234.0 takes, and no other form's. */
  const delivered = z
    .object({ receipt: z.unknown(), exactProof: z.unknown() })
    .parse(await Bun.file(path.join(input.root, 'delivered.json')).json());
  expect(Frozen0234AdmissionResponseSchema.safeParse(delivered).success).toBe(true);
  expect(ConsumerUpdateAdmissionResponseSchema.parse(delivered).exactProof).toMatchObject(
    { schema: 'consumer-update-owner-proof/v1', legacyInvocationIds: [] },
  );
}, 180_000);

for (const mode of ['expired', 'wrong-nonce', 'cancel']) {
  test(`the bridge worker holds the owner scope and refuses ${mode} admission before it changes the consumer`, async () => {
    const input = await running(BRIDGE);
    const before = await treeOf(input.consumerRoot);
    const completed = await input.finish(mode);
    expect(completed.code).toBe(1);
    expect(completed.terminalPhase).toBe('refused');
    expect(await treeOf(input.consumerRoot)).toEqual(before);
    expect(await Bun.file(path.join(input.consumerRoot, 'owner-admitted')).exists()).toBe(
      false,
    );
  }, 180_000);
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

test('a release that declares its reader refuses a consumer of 0.227.5 once its manifest is read, before any launch is written', async () => {
  const fixture = await refusedBeforeAnyLaunch(
    { installedVersion: '0.227.5' },
    'consumer-update-source-too-old',
  );
  expect(await receiptVersion(fixture.consumerRoot)).toBe('0.227.5');
}, 180_000);

test('a release the frozen record covers refuses the same consumer without a launch, naming the bridge command', async () => {
  await refusedBeforeAnyLaunch(
    { installedVersion: '0.227.5', target: { version: '0.236.0', declaration: null } },
    'devkit consumer-update . --version 0.234.0',
  );
}, 180_000);

test('a release that declares nothing and is past the frozen record has no protocol and is refused before any launch', async () => {
  await refusedBeforeAnyLaunch(
    { installedVersion: '0.234.0', target: { version: '0.239.0', declaration: null } },
    'consumer-update-target-protocol-unsupported',
  );
}, 180_000);
