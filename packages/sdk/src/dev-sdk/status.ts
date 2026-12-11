import path from 'node:path';
import { readBoundedRegularFile } from '../bounded-file.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { Sha256HexSchema } from '../wire-primitives.ts';
import {
  DEV_SDK_MANIFEST_FILENAME,
  DevSdkManifestSchema,
  DevSdkRefusal,
  type DevSdkStatus,
} from './contract.ts';
import { devSdkManifestConsistencyError, verifyDevSdkTarballSha } from './store.ts';

const MANIFEST_MAX_BYTES = 256 * 1024;

function brokenStatus(
  currentSourceHash: string | null,
  detail: string,
  extra: {
    readonly present?: boolean;
    readonly tarballExists?: boolean;
    readonly manifest?: DevSdkStatus['manifest'];
  } = {},
): DevSdkStatus {
  return {
    present: extra.present ?? true,
    state: 'broken',
    tarballExists: extra.tarballExists ?? false,
    matchesSource: null,
    currentSourceHash,
    manifest: extra.manifest ?? null,
    detail,
  };
}

/**
 * Inspect the integrity and freshness of a private dev-SDK cache directory.
 * Reports `absent`, `current`, `stale`, or `broken` fail-closed without following symlinks.
 */
export async function inspectDevSdkStatus(input: {
  readonly sdkDir: string;
  readonly expectedPackage?: string;
  readonly currentSourceHash?: string | null;
}): Promise<DevSdkStatus> {
  if (!path.isAbsolute(input.sdkDir) || input.sdkDir.includes('\0')) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      'sdkDir must be an absolute path without NUL bytes',
    );
  }
  const sdkDir = path.resolve(input.sdkDir);
  const currentSourceHash = input.currentSourceHash ?? null;
  if (
    currentSourceHash !== null &&
    !Sha256HexSchema.safeParse(currentSourceHash).success
  ) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      'currentSourceHash must be a 64-character lowercase SHA-256 hex digest when provided',
    );
  }

  const absent: DevSdkStatus = {
    present: false,
    state: 'absent',
    tarballExists: false,
    matchesSource: null,
    currentSourceHash,
    manifest: null,
    detail: null,
  };

  const dirInfo = await lstatOrNull(sdkDir);
  if (dirInfo === null) return absent;
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return brokenStatus(
      currentSourceHash,
      `sdkDir "${sdkDir}" is a symlink or non-directory`,
    );
  }

  const manifestPath = path.join(sdkDir, DEV_SDK_MANIFEST_FILENAME);
  const manifestInfo = await lstatOrNull(manifestPath);
  if (manifestInfo === null) return absent;
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
    return brokenStatus(
      currentSourceHash,
      `${DEV_SDK_MANIFEST_FILENAME} is a symlink or non-regular file`,
    );
  }

  let rawText: string;
  try {
    rawText = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
  } catch (cause) {
    return brokenStatus(
      currentSourceHash,
      `${DEV_SDK_MANIFEST_FILENAME} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    // tolerates: corrupted JSON manifest is surfaced honestly as `state: 'broken'`.
    return brokenStatus(
      currentSourceHash,
      `${DEV_SDK_MANIFEST_FILENAME} is not valid JSON`,
    );
  }
  const parsed = DevSdkManifestSchema.safeParse(rawJson);
  if (!parsed.success) {
    return brokenStatus(
      currentSourceHash,
      `${DEV_SDK_MANIFEST_FILENAME} failed schema validation: ${parsed.error.issues[0]?.message ?? 'invalid schema'}`,
    );
  }
  const manifest = parsed.data;
  if (input.expectedPackage !== undefined && manifest.package !== input.expectedPackage) {
    return brokenStatus(
      currentSourceHash,
      `manifest package "${manifest.package}" does not match expected "${input.expectedPackage}"`,
      { manifest },
    );
  }
  const consistencyError = devSdkManifestConsistencyError(sdkDir, manifest);
  if (consistencyError !== null) {
    return brokenStatus(currentSourceHash, consistencyError, { manifest });
  }

  const tarballCheck = await verifyDevSdkTarballSha(
    manifest.tarball,
    manifest.tarballSha256,
  );
  if (!tarballCheck.ok) {
    return brokenStatus(
      currentSourceHash,
      tarballCheck.detail ?? `tarball failed verification: ${manifest.tarball}`,
      { tarballExists: tarballCheck.exists, manifest },
    );
  }

  if (currentSourceHash === null) {
    return {
      present: true,
      state: 'current',
      tarballExists: true,
      matchesSource: null,
      currentSourceHash: null,
      manifest,
      detail: 'source hash not supplied; cached tarball integrity verified',
    };
  }
  const matchesSource = manifest.sdkContentHash === currentSourceHash;
  return {
    present: true,
    state: matchesSource ? 'current' : 'stale',
    tarballExists: true,
    matchesSource,
    currentSourceHash,
    manifest,
    detail: matchesSource
      ? null
      : `cached sdkContentHash ${manifest.sdkContentHash.slice(0, 12)} differs from current source ${currentSourceHash.slice(0, 12)}`,
  };
}
