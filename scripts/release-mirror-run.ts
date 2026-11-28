import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { runFiniteCommand, verifyDevKitSuite } from 'stitchdevkit';
import { durableFiles } from '../packages/sdk/src/durable-file.ts';
import {
  appendMirrorAttempt,
  type MirrorState,
  MirrorStateSchema,
} from './release-mirror-contract.ts';
import { prepareMirrorSuite } from './release-mirror-source.ts';
import {
  type ReleaseOwnerProfile,
  type ReleaseReceipt,
  ReleaseReceiptSchema,
  ReleaseTransactionStateSchema,
} from './release-transaction/contract.ts';
import {
  boundedRegularFileSize,
  createBoundedTail,
  readRootOwnedFile,
  readRootOwnedFileIfPresent,
} from './release-transaction/io.ts';
import { createCanonicalReleaseObservationStore } from './release-transaction/observation.ts';
import { verifyTerminalReceipt } from './release-transaction/receipt-verification.ts';

/** One git or `gh` command in the checkout: a git read or a push to the mirror remote is a line or a progress report. */
const MIRROR_COMMAND_TIMEOUT_MS = 10 * 60_000;

/** One manifest and the current artifact pair; historical bytes remain origin evidence. */
const MIRROR_ASSET_COUNT = 3;
const ARCHIVE_ASSET_MAX_BYTES = 536_870_912;
const SIDECAR_ASSET_MAX_BYTES = 1_048_576;

export type MirrorCommand = (argv: readonly [string, ...string[]]) => Promise<string>;

/**
 * What the mirror takes from the machine: the command door, the signed-origin reader,
 * the verifier of the downloaded suite, the receipt verifier and the clock. Production
 * supplies them in `release-mirror.ts`; a test supplies a recording door and a clock.
 */
export interface MirrorDependencies {
  run: MirrorCommand;
  ownerUid: number;
  verifyReceipt: typeof verifyTerminalReceipt;
  prepareSuite: typeof prepareMirrorSuite;
  verifyDownloadedSuite(manifestPath: string): Promise<{ suiteDigest: string }>;
  now(): Date;
}

export type MirrorOutcome =
  | { status: 'mirror-disabled'; version: string }
  | { status: 'mirror-deferred'; version: string; nextRetryAt: string }
  | { status: 'mirrored'; version: string }
  | { status: 'mirror-pending'; version: string; message: string };

/** The bounded runner of git, `gh` and `prlimit` inside the checkout the profile names. */
export function createMirrorCommand(repositoryRoot: string): MirrorCommand {
  return async (argv) => {
    const tails = { stdout: createBoundedTail(), stderr: createBoundedTail() };
    const outcome = await runFiniteCommand({
      argv,
      cwd: repositoryRoot,
      environment: 'ambient',
      descendants: {
        leave:
          'a git remote over ssh may reuse an ssh ControlPersist master from the operator configuration',
      },
      output: { stream: (bytes, channel) => tails[channel].write(bytes) },
      timeoutMs: MIRROR_COMMAND_TIMEOUT_MS,
    });
    if (outcome.exitCode !== 0)
      throw new Error(
        `${argv[0]} ${outcome.exitCode === null ? `terminated by ${outcome.signal}` : `exited ${outcome.exitCode}`}: ${tails.stderr.finish().slice(-2000)}`,
      );
    return tails.stdout.finish().trim();
  };
}

export function productionMirrorDependencies(
  profile: Pick<ReleaseOwnerProfile, 'repositoryRoot'>,
): MirrorDependencies {
  return {
    run: createMirrorCommand(profile.repositoryRoot),
    ownerUid: 0,
    verifyReceipt: verifyTerminalReceipt,
    prepareSuite: prepareMirrorSuite,
    verifyDownloadedSuite: (manifestPath) =>
      verifyDevKitSuite(manifestPath, { anchoredDirectory: true }),
    now: () => new Date(),
  };
}

/** The observation of a mirror attempt may fail without failing it; the cause is logged, not dropped. */
function observationFailed(cause: unknown): void {
  console.error('release-mirror-observation-failed:', cause);
}

/** What one mirror attempt works on: the sealed profile, the machine and the scratch it must remove. */
interface MirrorAttempt {
  profile: ReleaseOwnerProfile;
  deps: MirrorDependencies;
  transactionRoot: string;
  scratchRoots: string[];
}

const readReceipt = async (attempt: MirrorAttempt) =>
  ReleaseReceiptSchema.parse(
    JSON.parse(
      await readRootOwnedFile(
        path.join(attempt.transactionRoot, 'receipt.json'),
        262_144,
        attempt.deps.ownerUid,
      ),
    ),
  );

/** The exact annotated tag object goes to the remote, and what the remote reports is compared with the local one. */
async function pushCanonicalTag(attempt: MirrorAttempt, tag: string): Promise<string> {
  const { deps, profile } = attempt;
  const localTagObject = await deps.run(['git', 'rev-parse', `refs/tags/${tag}`]);
  await deps.run(['git', 'push', profile.mirror.remote, `refs/tags/${tag}`]);
  const remoteTag = (
    await deps.run([
      'git',
      'ls-remote',
      '--tags',
      profile.mirror.remote,
      `refs/tags/${tag}`,
    ])
  ).split(/\s+/)[0];
  if (remoteTag !== localTagObject)
    throw new Error('Remote annotated tag object conflicts with canonical tag');
  return localTagObject;
}

/**
 * The three files of the suite, materialized from the signed origin by the receipt's identity
 * into a scratch of this attempt, and uploaded as the release of the tag unless it exists.
 */
async function uploadSuite(
  attempt: MirrorAttempt,
  input: { receipt: ReleaseReceipt; publicKeyPem: string; tag: string },
): Promise<{ assets: string[]; staging: string }> {
  const { deps, profile } = attempt;
  const stagingRoot = path.join(attempt.transactionRoot, 'mirror-staging');
  await mkdir(stagingRoot, { recursive: true });
  const scratch = await mkdtemp(path.join(stagingRoot, 'attempt-'));
  attempt.scratchRoots.push(scratch);
  const staging = path.join(scratch, 'suite');
  const canonical = await deps.prepareSuite({
    originRoot: profile.originRoot,
    publicKeyPem: input.publicKeyPem,
    version: input.receipt.version,
    suiteDigest: input.receipt.suiteDigest,
    releaseDigest: input.receipt.releaseDigest,
    destination: staging,
  });
  const assets = [
    path.basename(canonical.manifestPath),
    ...canonical.suite.packages.flatMap((entry) => [entry.archive, entry.manifest]),
  ];
  if (assets.length !== MIRROR_ASSET_COUNT)
    throw new Error('Canonical mirror asset inventory is not exact-three');
  // tolerates: a view that is not answered reads as "no release yet"; `gh release create` then refuses when one exists, so nothing is overwritten.
  const exists = await deps
    .run(['gh', 'release', 'view', input.tag, '--json', 'tagName'])
    .then(
      () => true,
      () => false,
    );
  if (!exists) {
    await deps.run([
      'gh',
      'release',
      'create',
      input.tag,
      ...assets.map((asset) => path.join(staging, asset)),
      '--verify-tag',
      '--title',
      `StitchDevKit ${profile.version} (mirror)`,
      '--notes',
      `Canonical internal-origin receipt: ${input.receipt.receiptDigest}`,
    ]);
  }
  return { assets, staging };
}

/**
 * Download every uploaded file back, each under a size cap equal to the file that was uploaded,
 * and compare the suite digest of what came back with the one the signed receipt names.
 */
async function verifyDownload(
  attempt: MirrorAttempt,
  input: { receipt: ReleaseReceipt; tag: string; assets: string[]; staging: string },
): Promise<void> {
  const { deps } = attempt;
  const downloads = path.join(attempt.transactionRoot, 'mirror-downloads');
  await mkdir(downloads, { recursive: true });
  const downloadRoot = await mkdtemp(path.join(downloads, 'verify-'));
  attempt.scratchRoots.push(downloadRoot);
  for (const asset of input.assets) {
    const expectedBytes = await boundedRegularFileSize(
      path.join(input.staging, asset),
      asset.endsWith('.tgz') ? ARCHIVE_ASSET_MAX_BYTES : SIDECAR_ASSET_MAX_BYTES,
    );
    await deps.run([
      'prlimit',
      `--fsize=${expectedBytes}`,
      '--',
      'gh',
      'release',
      'download',
      input.tag,
      '--pattern',
      asset,
      '--dir',
      downloadRoot,
    ]);
  }
  const downloaded = await deps.verifyDownloadedSuite(
    path.join(downloadRoot, input.assets[0] ?? ''),
  );
  if (downloaded.suiteDigest !== input.receipt.suiteDigest) {
    throw new Error('Downloaded mirror bytes disagree with the signed canonical receipt');
  }
}

/**
 * Publish one verified release to the forge mirror, and say what happened.
 *
 * The mirror is a witness: it pushes the exact annotated tag object and uploads the
 * three files of the suite, then downloads them back and compares the suite digest
 * with the one the signed receipt names. The suite it uploads is read from the
 * signed origin by the receipt's own version and digests, never from transaction
 * scratch, so a retry after the scratch was reclaimed uploads the same bytes. An
 * attempt that fails is recorded with its retry time and reported, not thrown: the
 * release it witnesses already stands.
 */
export async function runOwnerMirror(
  profile: ReleaseOwnerProfile,
  deps: MirrorDependencies,
): Promise<MirrorOutcome> {
  const transactionRoot = path.join(profile.stateRoot, profile.version);
  const mirrorState = path.join(transactionRoot, 'mirror.json');
  const startedAt = deps.now().toISOString();
  if (!profile.mirror.enabled)
    return { status: 'mirror-disabled', version: profile.version };
  const priorRaw = await readRootOwnedFileIfPresent(mirrorState, 262_144, deps.ownerUid);
  const priorState: MirrorState | null =
    priorRaw === null ? null : MirrorStateSchema.parse(JSON.parse(priorRaw));
  if (
    priorState?.status === 'mirror-pending' &&
    priorState.nextRetryAt &&
    Date.parse(priorState.nextRetryAt) > deps.now().getTime()
  ) {
    return {
      status: 'mirror-deferred',
      version: profile.version,
      nextRetryAt: priorState.nextRetryAt,
    };
  }
  const attempt: MirrorAttempt = { profile, deps, transactionRoot, scratchRoots: [] };
  /** The attempt is written as the mirror's own state, then observed; observing may fail without failing it. */
  const record = async (
    input: Parameters<typeof appendMirrorAttempt>[0],
  ): Promise<void> => {
    await durableFiles.replace(
      `${JSON.stringify(appendMirrorAttempt(input), null, 2)}\n`,
      mirrorState,
    );
    await observe(attempt).catch(observationFailed);
  };
  try {
    const receipt = await readReceipt(attempt);
    const publicKeyPem = await readRootOwnedFile(
      profile.publicKeyPath,
      16_384,
      deps.ownerUid,
    );
    const verification = await deps.verifyReceipt({ profile, receipt, publicKeyPem });
    if (!verification.verified) {
      throw new Error(
        `Canonical receipt is not independently verifiable: ${verification.reason}`,
      );
    }
    const tag = `v${profile.version}`;
    const localTagObject = await pushCanonicalTag(attempt, tag);
    const uploaded = await uploadSuite(attempt, { receipt, publicKeyPem, tag });
    await verifyDownload(attempt, { receipt, tag, ...uploaded });
    await record({
      previous: priorState,
      status: 'mirrored',
      version: profile.version,
      receiptDigest: receipt.receiptDigest,
      tagObject: localTagObject,
      startedAt,
      finishedAt: deps.now().toISOString(),
    });
    return { status: 'mirrored', version: profile.version };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message.slice(0, 2000)
        : String(error).slice(0, 2000);
    const receipt = await readReceipt(attempt).catch((cause: unknown) => {
      // The failed attempt is recorded without a receipt digest; the log says why there is none.
      console.error('release-mirror-receipt-unreadable:', cause);
      return null;
    });
    // tolerates: this records a failed attempt that is already being reported; an unreadable tag is recorded as no tag object.
    const localTagObject = await deps
      .run(['git', 'rev-parse', `refs/tags/v${profile.version}`])
      .catch(() => null);
    await record({
      previous: priorState,
      status: 'mirror-pending',
      version: profile.version,
      receiptDigest: receipt?.receiptDigest ?? null,
      tagObject: localTagObject,
      startedAt,
      finishedAt: deps.now().toISOString(),
      message,
    });
    return { status: 'mirror-pending', version: profile.version, message };
  } finally {
    await Promise.all(
      attempt.scratchRoots.map((root) => rm(root, { recursive: true, force: true })),
    );
  }
}

/** The mirror's view of the transaction state, appended to the observation lane as a mirror event. */
async function observe(attempt: MirrorAttempt): Promise<void> {
  const state = ReleaseTransactionStateSchema.parse(
    JSON.parse(
      await readRootOwnedFile(
        path.join(attempt.transactionRoot, 'state.json'),
        262_144,
        attempt.deps.ownerUid,
      ),
    ),
  );
  await createCanonicalReleaseObservationStore({
    stateRoot: attempt.profile.stateRoot,
    expectedUid: attempt.deps.ownerUid,
    mirrorEnabled: attempt.profile.mirror.enabled,
  }).appendState(state, 'release-verified', 'mirror');
}
