import { cp, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../packages/sdk/src/command.ts';
import { assertPackedPackageContract } from '../packages/sdk/src/packed-package.ts';
import {
  generateReleaseOriginIdentity,
  readReleaseOriginPrivateKey,
  readReleaseOriginPublicKey,
} from '../packages/sdk/src/release-origin-identity.ts';
import {
  materializeReleaseOriginSource,
  materializeReleaseOriginSuite,
} from '../packages/sdk/src/release-origin-materialize.ts';
import {
  promoteReleaseOrigin,
  stageReleaseOrigin,
} from '../packages/sdk/src/release-origin-publish.ts';
import { readReleaseOrigin } from '../packages/sdk/src/release-origin-read.ts';
import { acquireRunScratch } from '../packages/sdk/src/run-scratch.ts';
import {
  assertCurrentDevKitSuite,
  readSuiteManifest,
  verifyDevKitSuite,
} from '../packages/sdk/src/suite.ts';
import { packRelease } from './pack-release.ts';
import { runPackagedCliSuiteSmoke } from './packaged-cli-suite-smoke.ts';
import { runPackagedConsumerSmoke } from './packaged-consumer-smoke.ts';

/** The smoke's own git and tar calls: bounded, and their only output is a diagnostic or one listing. */
const SMOKE_COMMAND_TIMEOUT_MS = 120_000;
const DIAGNOSTIC_MAX_BYTES = 64 * 1024;
const ARCHIVE_LISTING_MAX_BYTES = 16 * 1024 * 1024;

const SmokeSourceMetadataSchema = z.object({
  version: z.string(),
  devDependencies: z.object({ stitchkit: z.string() }),
});
const SmokePackageMetadataSchema = z.object({ version: z.string() });

/** Reuse qualified bytes from this exact source; never relabel another suite. */
async function reusePackedSuite(root: string, manifestPath: string) {
  const verified = await verifyDevKitSuite(manifestPath);
  const suite = await readSuiteManifest(manifestPath);
  if (verified.suiteDigest !== suite.suiteDigest)
    throw new Error('Release smoke suite changed after verification');
  assertCurrentDevKitSuite(suite);
  const source = SmokeSourceMetadataSchema.parse(
    JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
  );
  const ownPackage = SmokePackageMetadataSchema.parse(
    JSON.parse(await readFile(path.join(root, 'packages/sdk/package.json'), 'utf8')),
  );
  const status = await runFiniteCommand({
    argv: ['git', 'status', '--porcelain'],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: DIAGNOSTIC_MAX_BYTES } },
    timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
  });
  requireExitZero(status, 'git status --porcelain');
  if (commandText(status, 'stdout', { trim: true }))
    throw new Error('Release smoke source is not clean');
  const head = await runFiniteCommand({
    argv: ['git', 'rev-parse', 'HEAD'],
    cwd: root,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: DIAGNOSTIC_MAX_BYTES } },
    timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
  });
  requireExitZero(head, 'git rev-parse HEAD');
  if (suite.sourceSha !== commandText(head, 'stdout', { trim: true }))
    throw new Error('Release smoke suite source differs from source HEAD');
  if (suite.version !== source.version || suite.version !== ownPackage.version)
    throw new Error('Release smoke suite version differs from source');
  for (const entry of suite.packages)
    await assertPackedPackageContract({
      archivePath: path.join(path.dirname(manifestPath), entry.archive),
      expectedName: entry.name,
      expectedVersion: suite.version,
      expectedStitchkitVersion: source.devDependencies.stitchkit,
    });
  return { manifestPath, version: suite.version };
}

export async function runReleaseSmoke(
  root: string,
  options: {
    /** Reuse this verified exact-HEAD suite instead of rebuilding identical bytes. */
    suiteManifestPath?: string;
    packagedConsumer?: boolean;
    /** Run the application on this StitchKit independently of the suite's qualified version. */
    stitchkit?: string;
    /** Omit only this qualification stage when the caller explicitly selects a narrower smoke. */
    suiteUpdate?: boolean;
  } = {},
): Promise<void> {
  const scratch = await acquireRunScratch({ prefix: 'release-smoke' });
  const temporaryRoot = scratch.root;
  try {
    const packed =
      options.suiteManifestPath === undefined
        ? await packRelease({
            root,
            outputRoot: path.join(temporaryRoot, 'release'),
            libraryCacheRoot: null,
          })
        : await reusePackedSuite(root, path.resolve(options.suiteManifestPath));
    const outputRoot = path.dirname(packed.manifestPath);
    const suite = await verifyDevKitSuite(packed.manifestPath);
    const assets = (await readdir(outputRoot)).sort();
    const expectedAssets = 1 + 2 * suite.packages.length;
    if (assets.length !== expectedAssets) {
      throw new Error(
        `Release smoke expected ${expectedAssets} assets, found ${assets.length}`,
      );
    }
    if (suite.version !== packed.version) {
      throw new Error(
        `Packed suite version differs: ${suite.version} != ${packed.version}`,
      );
    }
    const runSignedOriginRoundTrip = async () => {
      const privateKeyPath = path.join(temporaryRoot, 'origin-private.pem');
      const publicKeyPath = path.join(temporaryRoot, 'origin-public.pem');
      await generateReleaseOriginIdentity({ privateKeyPath, publicKeyPath });
      const sourceArchivePath = path.join(
        temporaryRoot,
        `stitchdevkit-source-${suite.version}.tar.gz`,
      );
      requireExitZero(
        await runFiniteCommand({
          argv: [
            'git',
            'archive',
            '--format=tar.gz',
            `--output=${sourceArchivePath}`,
            'HEAD',
          ],
          cwd: root,
          environment: 'ambient',
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: DIAGNOSTIC_MAX_BYTES } },
          timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
        }),
        'git archive HEAD',
      );
      const publishedAt = new Date();
      const staged = await stageReleaseOrigin({
        originRoot: path.join(temporaryRoot, 'origin'),
        suiteManifestPath: packed.manifestPath,
        sourceArchivePath,
        privateKeyPem: await readReleaseOriginPrivateKey(privateKeyPath),
        producerId: 'release-smoke',
        publishedAt: publishedAt.toISOString(),
        expiresAt: new Date(
          publishedAt.getTime() + 90 * 24 * 60 * 60 * 1000,
        ).toISOString(),
        retentionUntil: new Date(
          publishedAt.getTime() + 365 * 24 * 60 * 60 * 1000,
        ).toISOString(),
      });
      await promoteReleaseOrigin({
        originRoot: path.join(temporaryRoot, 'origin'),
        stagedManifestPath: staged.stagedManifestPath,
        publicKeyPem: await readReleaseOriginPublicKey(publicKeyPath),
      });
      const backupRoot = path.join(temporaryRoot, 'origin-restored');
      await cp(path.join(temporaryRoot, 'origin'), backupRoot, { recursive: true });
      const origin = await readReleaseOrigin({
        originRoot: backupRoot,
        publicKeyPem: await readReleaseOriginPublicKey(publicKeyPath),
        version: suite.version,
        expectedSuiteDigest: suite.suiteDigest,
      });
      if (origin.status !== 'ok') {
        throw new Error(`Restored internal origin is ${origin.status}`);
      }
      const originSuite = await materializeReleaseOriginSuite({
        destination: path.join(temporaryRoot, 'origin-suite'),
        manifest: origin.manifest,
        objectPaths: origin.objectPaths,
      });
      await verifyDevKitSuite(originSuite.manifestPath);
      const originSource = await materializeReleaseOriginSource({
        destination: path.join(temporaryRoot, 'origin-source.tar.gz'),
        manifest: origin.manifest,
        objectPaths: origin.objectPaths,
      });
      const listing = await runFiniteCommand({
        argv: ['tar', '-tzf', originSource.sourceArchivePath],
        cwd: root,
        environment: 'ambient',
        descendants: 'terminate-after-leader',
        output: { capture: { maxBytes: ARCHIVE_LISTING_MAX_BYTES } },
        timeoutMs: SMOKE_COMMAND_TIMEOUT_MS,
      });
      requireExitZero(listing, 'tar -tzf origin source archive');
      const archivedFiles = commandText(listing, 'stdout', { trim: true });
      if (!archivedFiles.split('\n').includes('package.json')) {
        throw new Error('Internal origin source snapshot has no root package.json');
      }
      return { originSuite, backupRoot, publicKeyPath };
    };

    if (options.packagedConsumer !== false) {
      const [{ originSuite, backupRoot, publicKeyPath }] = await Promise.all([
        runSignedOriginRoundTrip(),
        runPackagedConsumerSmoke({
          consumerRoot: path.join(temporaryRoot, 'consumer'),
          outputRoot,
          version: suite.version,
          ...(options.stitchkit === undefined ? {} : { stitchkit: options.stitchkit }),
        }),
      ]);
      if (options.suiteUpdate !== false)
        await runPackagedCliSuiteSmoke({
          installedRoot: path.join(temporaryRoot, 'consumer/scripts/release'),
          suiteManifestPath: originSuite.manifestPath,
          originRoot: backupRoot,
          trustKeyPath: publicKeyPath,
        });
    } else {
      await runSignedOriginRoundTrip();
    }
    console.log(
      options.packagedConsumer === false
        ? `✓ release smoke ${suite.version}: ${expectedAssets} exact-SHA assets and restored signed origin verified`
        : `✓ release smoke ${suite.version}: ${expectedAssets} exact-SHA assets, signed origin restore and packaged consumer runner verified`,
    );
  } finally {
    await scratch.release();
  }
}

if (import.meta.main) {
  await runReleaseSmoke(path.resolve(import.meta.dir, '..'));
}
