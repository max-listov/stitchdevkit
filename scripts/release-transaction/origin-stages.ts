import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  materializeReleaseOriginSource,
  materializeReleaseOriginSuite,
  type ReleaseOriginManifest,
  ReleaseOriginManifestSchema,
  readReleaseOrigin,
  stageReleaseOrigin,
  updateReleaseOriginChannel,
  verifyDevKitSuite,
} from 'stitchdevkit';
import type { TransactionContext } from './context.ts';
import { GATE_COMMAND_TIMEOUT_MS } from './host-command.ts';
import { readRootOwnedFile } from './io.ts';
import { freezePackedTaskResults } from './task-results.ts';

/** Where the packed suite and the source archive of this transaction are laid down. */
export function assetPaths(tx: TransactionContext) {
  const assets = path.join(tx.root, 'assets');
  const suite = path.join(assets, 'suite');
  const source = path.join(assets, 'source');
  return {
    assets,
    suite,
    source,
    suiteManifest: path.join(suite, `stitchdevkit-${tx.profile.version}.manifest.json`),
    sourceArchive: path.join(source, `stitchdevkit-${tx.profile.version}-source.tar.gz`),
  };
}

/** Where the origin keeps a staged manifest until it is published. */
export function stagedManifestPath(
  tx: TransactionContext,
  releaseDigest: string,
): string {
  return path.join(tx.profile.originRoot, 'staging', `${releaseDigest}.json`);
}

/**
 * Pack the suite from the verified workspace, archive the sealed commit's source and
 * stage both in the signed origin. The pack runs as the gate account over bytes the
 * workspace verifier has just accepted; the archive is cut from the repository by
 * commit, not from the workspace.
 */
export async function packAndStageOrigin(
  tx: TransactionContext,
  input: { workspace: string; logs: string; privateKeyPem: string; invocationId: string },
): Promise<ReleaseOriginManifest> {
  const { profile, shell } = tx;
  const paths = assetPaths(tx);
  await rm(paths.assets, { recursive: true, force: true });
  await mkdir(paths.suite, { recursive: true });
  await mkdir(paths.source, { recursive: true });
  await shell.handToGateUser(paths.assets);
  await tx.environment.host({
    timeoutMs: GATE_COMMAND_TIMEOUT_MS,
    argv: ['bun', 'scripts/pack-release.ts', paths.suite, `v${profile.version}`],
    cwd: input.workspace,
    user: profile.gateUser,
    logFile: path.join(input.logs, '4-pack.log'),
  });
  await shell.root(
    [
      'git',
      'archive',
      '--format=tar.gz',
      `--output=${paths.sourceArchive}`,
      profile.candidateSha,
    ],
    profile.repositoryRoot,
  );
  tx.environment.signal?.throwIfAborted();
  await freezePackedTaskResults(tx, {
    invocationId: input.invocationId,
    suiteManifestPath: paths.suiteManifest,
  });
  tx.environment.signal?.throwIfAborted();
  const staged = await stageReleaseOrigin({
    originRoot: profile.originRoot,
    suiteManifestPath: paths.suiteManifest,
    sourceArchivePath: paths.sourceArchive,
    privateKeyPem: input.privateKeyPem,
    producerId: profile.producerId,
    publishedAt: new Date().toISOString(),
    expiresAt: profile.expiresAt,
    retentionUntil: profile.retentionUntil,
  });
  return staged.manifest;
}

/** The manifest a resumed transaction staged before it stopped, read back from the origin. */
export async function readStagedManifest(
  tx: TransactionContext,
  releaseDigest: string | null,
): Promise<ReleaseOriginManifest> {
  if (releaseDigest === null)
    throw new Error('Origin-staged state has no release digest');
  return ReleaseOriginManifestSchema.parse(
    JSON.parse(
      await readRootOwnedFile(
        stagedManifestPath(tx, releaseDigest),
        262_144,
        tx.environment.ownerUid,
      ),
    ),
  );
}

/** The manifest of a version a resumed transaction already published, which must be the one it recorded. */
export async function readPublishedManifest(
  tx: TransactionContext,
  input: {
    publicKeyPem: string;
    releaseDigest: string | null;
    suiteDigest: string | null;
  },
): Promise<ReleaseOriginManifest> {
  const published = await readReleaseOrigin({
    originRoot: tx.profile.originRoot,
    publicKeyPem: input.publicKeyPem,
    version: tx.profile.version,
  });
  if (
    published.status !== 'ok' ||
    published.manifest.releaseDigest !== input.releaseDigest ||
    published.manifest.suiteDigest !== input.suiteDigest
  ) {
    throw new Error('Immutable published version failed resume verification');
  }
  return published.manifest;
}

/** The channel moved to the new version, or another controller got there first. */
export type ChannelPromotion =
  | { status: 'promoted'; statementDigest: string; revision: number }
  | { status: 'fenced' };

export async function promoteChannel(
  tx: TransactionContext,
  input: {
    publicKeyPem: string;
    privateKeyPem: string;
    manifest: ReleaseOriginManifest;
    receiptDigest: string;
  },
): Promise<ChannelPromotion> {
  const { profile } = tx;
  tx.environment.signal?.throwIfAborted();
  const promoted = await updateReleaseOriginChannel({
    originRoot: profile.originRoot,
    publicKeyPem: input.publicKeyPem,
    privateKeyPem: input.privateKeyPem,
    channel: profile.channel,
    version: profile.version,
    releaseDigest: input.manifest.releaseDigest,
    receiptDigest: input.receiptDigest,
    action: 'promote',
    changedAt: profile.sealedAt,
    producerId: profile.producerId,
  });
  if (promoted.status === 'fenced') return { status: 'fenced' };
  return {
    status: 'promoted',
    statementDigest: promoted.statement.statementDigest,
    revision: promoted.statement.revision,
  };
}

/**
 * Read the release back the way a consumer would: through the origin's own reader
 * and trust key, the channel naming this receipt, and the suite materialized from
 * its objects and verified. Nothing the transaction held in memory is used.
 */
export async function verifyOriginIndependently(
  tx: TransactionContext,
  input: {
    publicKeyPem: string;
    manifest: ReleaseOriginManifest;
    channelStatementDigest: string;
    receiptDigest: string;
  },
): Promise<void> {
  const verified = await readReleaseOrigin({
    originRoot: tx.profile.originRoot,
    publicKeyPem: input.publicKeyPem,
    expectedSuiteDigest: input.manifest.suiteDigest,
  });
  if (
    verified.status !== 'ok' ||
    verified.channel?.statementDigest !== input.channelStatementDigest ||
    verified.channel.receiptDigest !== input.receiptDigest ||
    verified.manifest.releaseDigest !== input.manifest.releaseDigest
  ) {
    throw new Error(`Independent origin verification failed: ${verified.status}`);
  }
  const verificationRoot = path.join(tx.root, 'origin-verification');
  const suiteDestination = path.join(verificationRoot, 'suite');
  const sourceDestination = path.join(verificationRoot, 'source.tar.gz');
  await rm(verificationRoot, { recursive: true, force: true });
  const materializedSuite = await materializeReleaseOriginSuite({
    destination: suiteDestination,
    manifest: verified.manifest,
    objectPaths: verified.objectPaths,
  });
  await materializeReleaseOriginSource({
    destination: sourceDestination,
    manifest: verified.manifest,
    objectPaths: verified.objectPaths,
  });
  const suiteVerification = await verifyDevKitSuite(materializedSuite.manifestPath);
  if (suiteVerification.suiteDigest !== input.manifest.suiteDigest) {
    throw new Error('Materialized suite disagrees with signed origin manifest');
  }
}
