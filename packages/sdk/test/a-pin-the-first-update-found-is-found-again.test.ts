import { expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { MINIMUM_CONSUMER_RELEASE } from '../src/consumer-update/owner-protocol.ts';
import { formatConsumerUpdateSummary } from '../src/consumer-update/report.ts';
import { consumerUpdateResult } from '../src/consumer-update/schemas.ts';
import { planConsumerUpdate } from '../src/consumer-update/update.ts';
import { ownerWorkerExitCode } from '../src/consumer-update/worker-outcome.ts';
import { doctorConsumer } from '../src/doctor.ts';
import { applyPlanUnderTest } from './fixtures/apply-plan.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

/** The consumer as a commit holds it: the release a project last committed is what a pin is read against. */
async function commit(root: string): Promise<void> {
  await requireProcess(['git', 'add', '-A'], root);
  await requireProcess(
    [
      'git',
      '-c',
      'user.email=t@example.invalid',
      '-c',
      'user.name=T',
      'commit',
      '-q',
      '-m',
      'state',
    ],
    root,
  );
}

const digestOf = async (manifestPath: string): Promise<string> =>
  JSON.parse(await readFile(manifestPath, 'utf8')).suiteDigest;

const previousPins = async (root: string, publicKeyPem: string) =>
  (await doctorConsumer({ root, publicKeyPem })).checks.find(
    (check) => check.id === 'previous-release-pins',
  );

test('an applied upgrade preserves historical pins without action-required or a blocking doctor pin', async () => {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  await commit(current.consumerRoot);
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    current.origin,
  );
  const root = current.consumerRoot;
  const oldDigest = await digestOf(current.suiteManifestPath);
  const file = path.join(root, 'docs/research/release.md');
  const contents = `---\ntype: research\n---\nMeasured suite ${oldDigest}\n`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, contents);
  const first = await planConsumerUpdate({
    consumerRoot: root,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(first.staleReferences).toEqual([]);
  expect(first.historicalReferences).toMatchObject([
    { name: oldDigest, purpose: 'research' },
  ]);
  const applied = await applyPlanUnderTest(
    first.plan,
    first.staleReferences,
    first.digestScan,
  );
  if (applied.mode !== 'applied')
    throw new Error('The native plan must install the verified suite');
  const result = consumerUpdateResult(
    first.plan,
    'applied',
    first.staleReferences,
    first.digestScan,
    [],
    first.historicalReferences,
  );
  expect(
    ownerWorkerExitCode({
      mode: result.mode,
      staleReferences: result.staleReferences.length,
      followThrough: { status: 'completed' },
    }),
  ).toBe(0);
  const summary = formatConsumerUpdateSummary(result);
  expect(summary).toContain('historical reference(s) preserved');
  expect(summary).not.toContain('replace with');
  expect(await readFile(file, 'utf8')).toBe(contents);
  /* Prose is history: the doctor finds the digest there and does not block on it. */
  expect(await previousPins(root, next.binding.publicKeyPem)).toMatchObject({
    status: 'passed',
  });
  /* The negative control: the same digest in configuration is an active pin and blocks. */
  const active = path.join(root, 'active-config.json');
  await writeFile(active, JSON.stringify({ expectedSuiteDigest: oldDigest }));
  expect(await previousPins(root, next.binding.publicKeyPem)).toMatchObject({
    status: 'failed',
    blocking: true,
  });
  expect(await readFile(file, 'utf8')).toBe(contents);
});

/*
 * A consumer pins the installed suite's digest in a parity test. The update that replaces the
 * suite deletes its manifests, so the pin outlives the thing it named. Nothing is remembered in the
 * receipt for it: the commit still holds the release the pin was written for, so the doctor reads
 * the pin's value from there and names it until it is edited — with no second update to run.
 */
test('a pin found by the update is found again by the doctor, until it is edited', async () => {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    current.origin,
  );
  const root = current.consumerRoot;
  const oldDigest = await digestOf(current.suiteManifestPath);
  const newDigest = await digestOf(next.suiteManifestPath);
  const parity = path.join(root, 'parity.test.ts');
  await writeFile(parity, `const SUITE = '${oldDigest}';\n`);
  await commit(root);

  const first = await planConsumerUpdate({
    consumerRoot: root,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(first.digestScan).toBe('performed');
  expect(first.staleReferences).toEqual([
    {
      file: 'parity.test.ts',
      line: 1,
      name: oldDigest,
      kind: 'digest',
      replacement: newDigest,
    },
  ]);
  await applyPlanUnderTest(first.plan, first.staleReferences, first.digestScan);
  const receipt = JSON.parse(
    await readFile(path.join(root, '.devkit/dependencies.json'), 'utf8'),
  );
  expect(receipt.replaced).toBeUndefined();

  const pins = await previousPins(root, next.binding.publicKeyPem);
  expect(pins).toMatchObject({ status: 'failed', blocking: true });
  expect(pins?.detail).toContain('parity.test.ts:1');

  await writeFile(parity, `const SUITE = '${newDigest}';\n`);
  expect(await previousPins(root, next.binding.publicKeyPem)).toMatchObject({
    status: 'passed',
  });
});

test('two updates before a commit still name the pin of the release the commit holds', async () => {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    current.origin,
  );
  const after = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(2),
    {},
    current.origin,
  );
  const root = current.consumerRoot;
  const oldDigest = await digestOf(current.suiteManifestPath);
  await writeFile(path.join(root, 'parity.test.ts'), `const SUITE = '${oldDigest}';\n`);
  await commit(root);

  const first = await planConsumerUpdate({
    consumerRoot: root,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  });
  expect(first.staleReferences.map((pin) => pin.replacement)).toEqual([
    await digestOf(next.suiteManifestPath),
  ]);
  await applyPlanUnderTest(first.plan, first.staleReferences, first.digestScan);

  const second = await planConsumerUpdate({
    consumerRoot: root,
    suiteManifestPath: after.suiteManifestPath,
    binding: after.binding,
  });
  expect(second.staleReferences).toEqual([
    {
      file: 'parity.test.ts',
      line: 1,
      name: oldDigest,
      kind: 'digest',
      replacement: await digestOf(after.suiteManifestPath),
    },
  ]);
  await applyPlanUnderTest(second.plan, second.staleReferences, second.digestScan);
  expect(await previousPins(root, after.binding.publicKeyPem)).toMatchObject({
    status: 'failed',
    blocking: true,
  });
});

/*
 * The pin a project edited to the new digest is right, and an update repeated over the applied one
 * reads the installed release as the previous one. Its own digest is not a replaced one: naming it
 * "stale, replace with" itself sent a script that waits for a clean verdict round and round.
 */
test('a pin that already names the release being installed is not stale, and the old one still is', async () => {
  const current = await createSuiteFixture(tempRoot, MINIMUM_CONSUMER_RELEASE);
  await applyPlanUnderTest(await createConsumerInstallPlan(current));
  const next = await createSuiteFixture(
    tempRoot,
    releaseAfterMinimum(1),
    {},
    current.origin,
  );
  const root = current.consumerRoot;
  const oldDigest = await digestOf(current.suiteManifestPath);
  const newDigest = await digestOf(next.suiteManifestPath);
  const parity = path.join(root, 'parity.test.ts');
  await writeFile(parity, `const SUITE = '${oldDigest}';\n`);
  await commit(root);
  const input = {
    consumerRoot: root,
    suiteManifestPath: next.suiteManifestPath,
    binding: next.binding,
  };
  const first = await planConsumerUpdate(input);
  await applyPlanUnderTest(first.plan, first.staleReferences, first.digestScan);

  /* Edited to the new digest and repeated: nothing names the replaced release, and the verdict is clean. */
  await writeFile(parity, `const SUITE = '${newDigest}';\n`);
  const again = await planConsumerUpdate(input);
  expect(again.staleReferences).toEqual([]);

  /* The negative control: the old digest, still in the file, is still named, with the new one as its replacement. */
  await writeFile(parity, `const SUITE = '${oldDigest}';\n`);
  expect(
    (await planConsumerUpdate(input)).staleReferences.map((pin) => [
      pin.name,
      pin.replacement,
    ]),
  ).toEqual([[oldDigest, newDigest]]);
});
