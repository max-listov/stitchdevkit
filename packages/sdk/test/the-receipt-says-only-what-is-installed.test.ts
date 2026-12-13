import { expect, test } from 'bun:test';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import { createConsumerInstallPlan } from '../src/consumer-update/install.ts';
import { createSuiteFixture, releaseAfterMinimum } from './fixtures/suite-fixture.ts';

const tempRoot = temporaryRoots();

/*
 * The receipt records which release is installed and which files name it. Nothing else of the
 * machine, the consumer or the moment goes into it, so two consumers that install the same release
 * the same way hold the same bytes, and a diff of the receipt is always a change of what is installed.
 */
test('two consumers that install one release hold byte-for-byte the same receipt', async () => {
  const first = await createSuiteFixture(tempRoot, releaseAfterMinimum(1));
  const secondRoot = path.join(first.root, 'second-consumer');
  await cp(first.consumerRoot, secondRoot, { recursive: true });
  await requireProcess(['git', 'init', '-q'], secondRoot);
  const one = await createConsumerInstallPlan(first);
  const two = await createConsumerInstallPlan({ ...first, consumerRoot: secondRoot });
  expect(one.consumerRoot).not.toBe(two.consumerRoot);
  expect(two.receiptContent).toBe(one.receiptContent);
  /* The receipt carries these five keys and no others: no clock, no machine, no memory of a replaced release. */
  const other = JSON.parse(one.receiptContent);
  expect(other.schemaVersion).toBe(6);
  expect(Object.keys(other).sort()).toEqual([
    'archive',
    'packageFiles',
    'release',
    'runtimeGraphDigest',
    'schemaVersion',
  ]);
});
