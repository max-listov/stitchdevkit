import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createTestOrigin,
  publishSuite,
  type TestOrigin,
} from '../../packages/sdk/test/fixtures/signed-origin.ts';
import { createConsumer } from './consumer-canary-consumer.ts';
import { json, packSuite } from './consumer-canary-suite.ts';
import type { temporaryRoots } from './temp-root.ts';

/** The suites, the origin that signed them and the consumer that starts on the oldest of them. */
export interface CanaryWorld {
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
  /** The machine's origin profile, or empty when the file did not need one. */
  profileFile: string;
}

/**
 * The independent packs of independent source copies overlap; they are published in the order of
 * their versions, because the origin's stable channel only moves forward. A file that applies a
 * plan also needs the machine's profile in the node root this run owns, and removes it when it ends.
 */
export async function createCanaryWorld(input: {
  tempRoot: ReturnType<typeof temporaryRoots>;
  upgrade: boolean;
  nodeProfile: boolean;
}): Promise<CanaryWorld> {
  const temporaryRoot = await input.tempRoot('stitchdevkit-canary-');
  const [suiteManifestPath, historicalSuiteManifestPath, upgradeSuiteManifestPath] =
    await Promise.all([
      packSuite(path.join(temporaryRoot, 'wave-0.235.0'), '0.235.0'),
      packSuite(path.join(temporaryRoot, 'wave-0.234.0'), '0.234.0'),
      input.upgrade
        ? packSuite(path.join(temporaryRoot, 'wave-0.235.1'), '0.235.1')
        : Promise.resolve(''),
    ]);
  const origin = await createTestOrigin({
    root: await input.tempRoot('devkit-canary-origin-'),
  });
  const historicalRecord = {
    ...(await publishSuite(origin, historicalSuiteManifestPath)),
  };
  await publishSuite(origin, suiteManifestPath);
  if (input.upgrade) await publishSuite(origin, upgradeSuiteManifestPath);
  let profileFile = '';
  if (input.nodeProfile) {
    const nodeRoot = Bun.env.DEVKIT_NODE_ROOT;
    if (!nodeRoot) throw new Error('A test run owns a node root');
    profileFile = path.join(nodeRoot, 'etc/stitchdevkit/origin-profile.json');
    const publicKeyPath = path.join(temporaryRoot, 'origin-public.pem');
    await writeFile(publicKeyPath, origin.publicKeyPem);
    await json(profileFile, {
      schema: 'consumer-origin-profile/v1',
      originRoot: origin.originRoot,
      publicKeyPath,
    });
  }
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
    profileFile,
  };
}

export async function removeCanaryProfile(world: Pick<CanaryWorld, 'profileFile'>) {
  if (world.profileFile) await rm(world.profileFile, { force: true });
}
