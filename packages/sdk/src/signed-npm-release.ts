import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { NodeUpdateRefusal } from '../release/src/node/update/refusal.ts';
import {
  DEFAULT_GITHUB_RELEASES_API_BASE,
  readGithubReleaseHead,
} from '../release/src/node/update/source-github-releases.ts';
import { fetchBoundedWithRedirects } from '../release/src/node/update/source-github-releases-http.ts';
import { assertEd25519PublicKeyPem } from '../release/src/node/update/source-github-releases-signature.ts';
import { nodeUpdateHttpBase } from '../release/src/node/update/source-http.ts';
import { readConsumerReceipt } from './accountability/receipt-read.ts';
import { CONSUMER_RECEIPT_PATH } from './accountability/schemas.ts';
import { readBoundedRegularFile } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import { DEFAULT_SIGNED_RELEASE_REPOSITORY } from './consumer-verify-args.ts';
import {
  type NpmInstalledRelease,
  verifyInstalledNpmRelease,
} from './installed-npm-release.ts';
import { InstalledReleaseRefusal } from './installed-release-refusal.ts';

/** Environment variable carrying the trusted Ed25519 public key PEM for hosted CI npm verification. */
export const SIGNED_RELEASE_KEY_ENV = 'STITCHDEVKIT_RELEASE_PUBLIC_KEY';

const PUBLIC_KEY_MAX_BYTES = 64 * 1024;
const SIGNED_ARCHIVE_MAX_BYTES = 512 * 1024 ** 2;
const SIGNED_RELEASE_TIMEOUT_MS = 120_000;

export interface SignedNpmInstalledRelease extends NpmInstalledRelease {
  signedRelease: {
    repository: string;
    tagName: string;
    archiveName: string;
    archiveSha256: string;
    archiveIntegrity: string;
    publicKeySha256: string;
  };
}

/** Resolve the external Ed25519 public key PEM from `--release-key` or `STITCHDEVKIT_RELEASE_PUBLIC_KEY`. */
export async function resolveSignedReleasePublicKeyPem(input: {
  releaseKeyPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  if (input.releaseKeyPath !== undefined) {
    try {
      return await readBoundedRegularFile(input.releaseKeyPath, PUBLIC_KEY_MAX_BYTES);
    } catch (cause) {
      throw new InstalledReleaseRefusal(
        'signed-release-key-invalid',
        `Cannot read release public key file ${input.releaseKeyPath} (${cause instanceof Error ? cause.message : String(cause)})`,
      );
    }
  }
  const fromEnv = (input.env ?? Bun.env)[SIGNED_RELEASE_KEY_ENV]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  throw new InstalledReleaseRefusal(
    'signed-release-key-required',
    `Pass --release-key <public-key.pem> or set ${SIGNED_RELEASE_KEY_ENV} to verify the signed StitchDevKit release`,
  );
}

function mapGithubReleaseError(
  error: unknown,
  repository: string,
  version: string,
): never {
  if (error instanceof InstalledReleaseRefusal) throw error;
  if (error instanceof NodeUpdateRefusal) {
    if (error.code === 'source-verification' && error.qualifier === 'invalid-signature') {
      throw new InstalledReleaseRefusal(
        'release-signature-invalid',
        `Signed release v${version} from ${repository} failed Ed25519 signature verification against the supplied public key`,
      );
    }
    if (
      error.code === 'source-verification' &&
      error.qualifier === 'invalid-public-key'
    ) {
      throw new InstalledReleaseRefusal(
        'signed-release-key-invalid',
        'The supplied release public key is not a valid Ed25519 SPKI public key PEM',
      );
    }
    throw new InstalledReleaseRefusal(
      'signed-release-fetch-failed',
      `Failed to verify signed GitHub Release v${version} from ${repository} (${error.message})`,
    );
  }
  throw new InstalledReleaseRefusal(
    'signed-release-fetch-failed',
    `Failed to verify signed GitHub Release v${version} from ${repository} (${error instanceof Error ? error.message : String(error)})`,
  );
}

/**
 * Verify an npm-installed StitchDevKit consumer against its Ed25519-signed GitHub Release:
 * 1. Validates the external Ed25519 public key PEM before any network call.
 * 2. Refuses legacy `.devkit/dependencies.json` receipts (those belong to `--trust-key`).
 * 3. Verifies every consumer `package.json`, every `bun.lock` installation boundary, and every
 *    installed `node_modules/stitchdevkit/package.json` via `verifyInstalledNpmRelease`.
 * 4. Fetches `v<version>` from GitHub Releases, verifies `SHA256SUMS` + `SHA256SUMS.sig` strictly
 *    against the caller's Ed25519 public key, downloads `stitchdevkit-<version>.tgz`, checks its
 *    SHA-256 against the signed `SHA256SUMS`, computes its SHA-512 SRI integrity, and requires it
 *    to equal the integrity hash locked across all consumer lockfiles.
 */
export async function verifySignedNpmConsumerRelease(input: {
  root?: string;
  publicKeyPem: string;
  repository?: string;
  githubApiBaseUrl?: string;
  githubToken?: string;
  signal?: AbortSignal;
}): Promise<SignedNpmInstalledRelease> {
  let publicKeySha256: string;
  try {
    const key = assertEd25519PublicKeyPem(input.publicKeyPem);
    publicKeySha256 = sha256Hex(key.export({ format: 'der', type: 'spki' }));
  } catch (error) {
    if (error instanceof NodeUpdateRefusal) {
      throw new InstalledReleaseRefusal(
        'signed-release-key-invalid',
        'The supplied release public key is not a valid Ed25519 SPKI public key PEM',
      );
    }
    throw error;
  }

  const root = await realpath(path.resolve(input.root ?? process.cwd()));
  const receipt = await readConsumerReceipt(root);
  if (receipt.status !== 'absent') {
    throw new InstalledReleaseRefusal(
      'receipt-layout',
      `${CONSUMER_RECEIPT_PATH} is present; remove it to verify as an npm consumer, or use --trust-key for origin-suite verification`,
    );
  }

  const installed = await verifyInstalledNpmRelease(root);
  if (installed.devDelivery !== undefined) {
    throw new InstalledReleaseRefusal(
      'npm-version-not-exact',
      installed.devDelivery.kind === 'preview'
        ? `DevKit preview (${installed.version}, build ${installed.devDelivery.buildHash.slice(0, 12)}) is unsigned and cannot satisfy --signed-release verification; switch to the published release with devkit consumer-update before verifying a signed release`
        : `Temporary dev-delivery build (${installed.version}, build ${installed.devDelivery.buildHash.slice(0, 12)}) cannot satisfy --signed-release verification; run dev:restore before verifying a signed release`,
    );
  }
  const repository = input.repository ?? DEFAULT_SIGNED_RELEASE_REPOSITORY;
  const apiBase = nodeUpdateHttpBase(
    input.githubApiBaseUrl ?? DEFAULT_GITHUB_RELEASES_API_BASE,
  );
  const allowLoopbackHttp = apiBase.protocol === 'http:';
  const deadline = AbortSignal.timeout(SIGNED_RELEASE_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;

  let head: Awaited<ReturnType<typeof readGithubReleaseHead>>;
  try {
    head = await readGithubReleaseHead({
      source: {
        kind: 'github-releases',
        repository,
        ...(input.githubApiBaseUrl !== undefined
          ? { apiBaseUrl: input.githubApiBaseUrl }
          : {}),
      },
      version: installed.version,
      publicKeyPem: input.publicKeyPem,
      ...(input.githubToken ? { bearerToken: input.githubToken } : {}),
      signal,
    });
  } catch (error) {
    mapGithubReleaseError(error, repository, installed.version);
  }

  let archiveBytes: Uint8Array;
  try {
    archiveBytes = await fetchBoundedWithRedirects({
      url: head.archiveUrl,
      maxBytes: SIGNED_ARCHIVE_MAX_BYTES,
      allowLoopbackHttp,
      signal,
    });
  } catch (error) {
    mapGithubReleaseError(error, repository, installed.version);
  }

  const actualSha256 = sha256Hex(archiveBytes);
  if (actualSha256 !== head.archiveSha256) {
    throw new InstalledReleaseRefusal(
      'archive-mismatch',
      `Downloaded ${head.archiveName} from ${repository} ${head.tagName} has sha256 ${actualSha256}, expected signed ${head.archiveSha256}`,
    );
  }

  const archiveIntegrity = `sha512-${createHash('sha512').update(archiveBytes).digest('base64')}`;
  if (installed.integrity !== archiveIntegrity) {
    throw new InstalledReleaseRefusal(
      'npm-lockfile-mismatch',
      `Signed release archive ${head.archiveName} (${head.tagName}) has integrity ${archiveIntegrity}, while consumer lockfile(s) lock ${installed.integrity}`,
    );
  }

  return {
    ...installed,
    signedRelease: {
      repository: head.repository,
      tagName: head.tagName,
      archiveName: head.archiveName,
      archiveSha256: head.archiveSha256,
      archiveIntegrity,
      publicKeySha256,
    },
  };
}
