import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { MINIMUM_CONSUMER_RELEASE } from '../../packages/sdk/src/consumer-update/owner-protocol.ts';
import {
  createTestOrigin,
  publishSuite,
  type TestOrigin,
} from '../../packages/sdk/test/fixtures/signed-origin.ts';
import { releaseAfterMinimum } from '../../packages/sdk/test/fixtures/suite-fixture.ts';
import { createConsumer } from './consumer-canary-consumer.ts';
import { canaryTreeDigest, packSuite } from './consumer-canary-suite.ts';
import type { temporaryRoots } from './temp-root.ts';

/** The suites, the origin that signed them and the consumer that starts on the oldest of them. */
interface CanaryWorld {
  temporaryRoot: string;
  /** The release the consumer moves to. */
  suiteManifestPath: string;
  /** The release after it, for a consumer that moves on again; empty unless asked for. */
  upgradeSuiteManifestPath: string;
  /** The release the consumer starts on. */
  historicalSuiteManifestPath: string;
  consumerRoot: string;
  origin: TestOrigin;
  historicalRecord: Record<string, unknown>;
}

/**
 * The independent packs of independent source copies overlap; they are published in the order of
 * their versions, because the origin's stable channel only moves forward. Every plan, check and
 * verification is handed the origin's binding, so the world writes no machine profile: one in the
 * run's node root, which every test file reads at once, made each of them a machine with this
 * origin for as long as this world lived.
 */
export async function createCanaryWorld(input: {
  tempRoot: ReturnType<typeof temporaryRoots>;
  upgrade: boolean;
}): Promise<CanaryWorld> {
  const temporaryRoot = await input.tempRoot('stitchdevkit-canary-');
  const tree = await canaryTreeDigest();
  const [suiteManifestPath, historicalSuiteManifestPath, upgradeSuiteManifestPath] =
    await Promise.all([
      packSuite(
        path.join(temporaryRoot, `wave-${releaseAfterMinimum(1)}`),
        releaseAfterMinimum(1),
        {
          treeDigest: tree,
        },
      ),
      packSuite(
        path.join(temporaryRoot, `wave-${MINIMUM_CONSUMER_RELEASE}`),
        MINIMUM_CONSUMER_RELEASE,
        {
          treeDigest: tree,
        },
      ),
      input.upgrade
        ? packSuite(
            path.join(temporaryRoot, `wave-${releaseAfterMinimum(1, 1)}`),
            releaseAfterMinimum(1, 1),
            {
              treeDigest: tree,
            },
          )
        : Promise.resolve(''),
    ]);
  if ((await canaryTreeDigest()) !== tree)
    throw new Error(
      'consumer-canary-suite-source-changed: the author tree changed while its suite was packed',
    );
  const origin = await createTestOrigin({
    root: await input.tempRoot('devkit-canary-origin-'),
  });
  const historicalRecord = {
    ...(await publishSuite(origin, historicalSuiteManifestPath)),
  };
  await publishSuite(origin, suiteManifestPath);
  if (input.upgrade) await publishSuite(origin, upgradeSuiteManifestPath);
  const consumerRoot = path.join(temporaryRoot, 'consumer');
  await mkdir(consumerRoot, { recursive: true });
  await createConsumer(consumerRoot, {
    suiteManifestPath: historicalSuiteManifestPath,
    record: historicalRecord,
  });
  return {
    temporaryRoot,
    suiteManifestPath,
    upgradeSuiteManifestPath,
    historicalSuiteManifestPath,
    consumerRoot,
    origin,
    historicalRecord,
  };
}
