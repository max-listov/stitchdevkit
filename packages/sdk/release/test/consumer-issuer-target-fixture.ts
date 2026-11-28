import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type ConsumerUpdateOwnerProof,
  consumerUpdaterRuntimeDigest,
  createSuiteManifest,
  DEVKIT_PACKAGE_NAME,
  type DevKitPackageName,
  extractTargetUpdater,
  fileSha256,
  promoteReleaseOrigin,
  requireExitZero,
  runFiniteCommand,
  stageReleaseOrigin,
  verifyDevKitSuite,
} from 'stitchdevkit';
import { CURRENT_PACKAGE_SUPPLY } from '../../src/package-supply-contract.ts';
import type { ConsumerUpdateIssuerProfile } from '../src/consumer-update/issuer-contract.ts';

/** Signed neutral bytes exercise issuer reconstruction independently of the peer transport fixture. */
export async function createConsumerIssuerTargetFixture(
  profile: ConsumerUpdateIssuerProfile,
  proof: ConsumerUpdateOwnerProof,
) {
  const root = path.dirname(profile.privateKeyPath);
  const staging = path.join(root, 'target-suite');
  await mkdir(staging);
  const version = proof.lease.launch.suite.version;
  const sourceSha = proof.lease.launch.suite.sourceSha;
  const packages = [];
  const name: DevKitPackageName = DEVKIT_PACKAGE_NAME;
  const packageRoot = path.join(root, `target-${name.split('/')[1]}`);
  await mkdir(path.join(packageRoot, 'src'), { recursive: true });
  await writeFile(
    path.join(packageRoot, 'src/index.js'),
    'export const neutral = true;\n',
  );
  const isDevkit = name === 'stitchdevkit';
  await writeFile(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name,
      version,
      type: 'module',
      ...(isDevkit
        ? {
            entrypoints: { update: './lib/entrypoints/update.js' },
            devkitSupply: CURRENT_PACKAGE_SUPPLY,
          }
        : {}),
    }),
  );
  if (isDevkit) {
    await mkdir(path.join(packageRoot, 'lib/entrypoints'), { recursive: true });
    await writeFile(
      path.join(packageRoot, 'lib/entrypoints/update.js'),
      '#!/usr/bin/env bun\nconsole.log("neutral fixture");\n',
    );
  }
  const pack = await runFiniteCommand({
    argv: [
      process.execPath,
      'pm',
      'pack',
      '--destination',
      staging,
      '--ignore-scripts',
      '--quiet',
    ],
    cwd: packageRoot,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1_048_576 } },
    timeoutMs: 120_000,
  });
  requireExitZero(pack, 'bun pm pack');
  const archive = `${name.replace(/^@/, '').replaceAll('/', '-')}-${version}.tgz`;
  const sha256 = await fileSha256(path.join(staging, archive));
  const packageManifest = `${archive}.manifest.json`;
  await writeFile(
    path.join(staging, packageManifest),
    JSON.stringify({ name, version, sourceSha, archive, sha256 }),
  );
  packages.push({
    name,
    version,
    archive,
    manifest: packageManifest,
    sha256,
    manifestSha256: await fileSha256(path.join(staging, packageManifest)),
  });
  const manifestPath = path.join(staging, `stitchdevkit-${version}.manifest.json`);
  const manifest = createSuiteManifest({ version, sourceSha, packages });
  await writeFile(manifestPath, JSON.stringify(manifest));
  const sourceArchivePath = path.join(root, 'neutral-source.tar.gz');
  await writeFile(sourceArchivePath, 'neutral fixture source archive');
  const now = Date.now();
  const staged = await stageReleaseOrigin({
    originRoot: profile.originRoot,
    suiteManifestPath: manifestPath,
    sourceArchivePath,
    privateKeyPem: await readFile(profile.privateKeyPath, 'utf8'),
    producerId: 'issuer-neutral-fixture',
    publishedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600_000).toISOString(),
    retentionUntil: new Date(now + 7200_000).toISOString(),
  });
  await promoteReleaseOrigin({
    originRoot: profile.originRoot,
    stagedManifestPath: staged.stagedManifestPath,
    publicKeyPem: await readFile(profile.publicKeyPath, 'utf8'),
  });
  const extracted = await extractTargetUpdater({
    staging,
    suite: await verifyDevKitSuite(manifestPath),
  });
  try {
    return {
      suiteDigest: manifest.suiteDigest,
      updaterDigest: await consumerUpdaterRuntimeDigest(
        path.join(extracted.scratch.root, 'package'),
      ),
    };
  } finally {
    await extracted.scratch.release();
  }
}
