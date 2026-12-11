import { chmod, lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { readBoundedRegularBytes, readBoundedRegularFile } from '../bounded-file.ts';
import { sha256Hex } from '../canonical-json.ts';
import { lstatOrNull } from '../fs-presence.ts';
import { withRunScratch } from '../run-scratch.ts';
import {
  DEFAULT_DEV_SDK_KEEP_TARBALLS,
  DEV_SDK_MANIFEST_FILENAME,
  DEV_SDK_MANIFEST_SCHEMA_VERSION,
  type DevSdkManifest,
  DevSdkManifestSchema,
  DevSdkPackageNameSchema,
  DevSdkRefusal,
  devSdkTarballFilename,
  formatDevSdkVersion,
  isDevSdkTarballFilename,
} from './contract.ts';

const MANIFEST_MAX_BYTES = 256 * 1024;
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;

/** Context supplied to a project's `pack` callback during `publishDevSdk`. */
export interface PublishDevSdkPackContext {
  readonly devVersion: string;
  readonly baseVersion: string;
  readonly sdkContentHash: string;
  readonly stageDir: string;
}

/** Packed tarball payload returned by the caller's `pack` callback. */
export type PublishDevSdkPackResult =
  | { readonly tarballBytes: Uint8Array }
  | { readonly tarballPath: string };

/** Inputs for publishing (or reusing) a content-addressed local dev-SDK tarball. */
export interface PublishDevSdkInput {
  readonly sdkDir: string;
  readonly packageName: string;
  readonly baseVersion: string;
  readonly sdkContentHash: string;
  readonly head: string;
  readonly sourceDir: string;
  readonly force?: boolean;
  readonly keepTarballs?: number;
  readonly now?: () => Date;
  readonly pack: (context: PublishDevSdkPackContext) => Promise<PublishDevSdkPackResult>;
}

/** Result returned by `publishDevSdk`. */
export interface PublishDevSdkResult {
  readonly manifest: DevSdkManifest;
  readonly reused: boolean;
  readonly rotatedFiles: readonly string[];
}

/** Result returned by `clearDevSdk`. */
export interface ClearDevSdkResult {
  readonly removedFiles: readonly string[];
}

function assertAbsolutePath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes('\0')) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `${label} must be an absolute path without NUL bytes`,
    );
  }
  return path.resolve(value);
}

async function inspectSafeDirectory(
  directory: string,
  label: string,
): Promise<'absent' | 'directory'> {
  const existing = await lstatOrNull(directory);
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new DevSdkRefusal(
        'dev-sdk-unsafe-path',
        `${label} "${directory}" must be a real directory (not a symlink or file)`,
      );
    }
    return 'directory';
  }
  let cursor = path.dirname(directory);
  while (true) {
    const ancestor = await lstatOrNull(cursor);
    if (ancestor !== null) {
      if (ancestor.isSymbolicLink() || !ancestor.isDirectory()) {
        throw new DevSdkRefusal(
          'dev-sdk-unsafe-path',
          `${label} ancestor "${cursor}" must be a real directory (not a symlink or file)`,
        );
      }
      return 'absent';
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return 'absent';
    cursor = parent;
  }
}

/**
 * Ensure `sdkDir` exists as a private (`0o700`) real directory.
 * Refuses symlinks and non-directories fail-closed on `sdkDir` or its nearest existing ancestor.
 */
export async function ensurePrivateDevSdkDir(sdkDir: string): Promise<void> {
  const resolved = assertAbsolutePath(sdkDir, 'sdkDir');
  const state = await inspectSafeDirectory(resolved, 'sdkDir');
  if (state === 'absent') {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
  }
  const verify = await lstatOrNull(resolved);
  if (verify === null || verify.isSymbolicLink() || !verify.isDirectory()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `sdkDir "${resolved}" is not a real directory after creation`,
    );
  }
  await chmod(resolved, 0o700);
}

async function assertNotSymlinkFile(filePath: string, label: string): Promise<void> {
  const info = await lstatOrNull(filePath);
  if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `${label} "${filePath}" must be a regular non-symlink file`,
    );
  }
}

/** Verify `manifest.devVersion` and `manifest.tarball` match canonical values confined to `sdkDir`. */
export function devSdkManifestConsistencyError(
  sdkDir: string,
  manifest: DevSdkManifest,
): string | null {
  const expectedDevVersion = formatDevSdkVersion(
    manifest.baseVersion,
    manifest.sdkContentHash,
  );
  if (manifest.devVersion !== expectedDevVersion) {
    return `manifest devVersion "${manifest.devVersion}" does not match baseVersion + sdkContentHash (expected "${expectedDevVersion}")`;
  }
  const expectedTarball = path.join(
    path.resolve(sdkDir),
    devSdkTarballFilename(manifest.package, manifest.devVersion),
  );
  if (manifest.tarball !== expectedTarball) {
    return `manifest tarball "${manifest.tarball}" does not match canonical path "${expectedTarball}"`;
  }
  return null;
}

/**
 * Read and validate `<sdkDir>/current.json` without following symlinks.
 * Throws `DevSdkRefusal('dev-sdk-unsafe-path')` if `sdkDir` or `current.json` is a symlink;
 * returns `null` if absent, malformed, schema-invalid, internally inconsistent, or for a different `expectedPackage`.
 */
export async function readDevSdkManifest(
  sdkDir: string,
  options?: { readonly expectedPackage?: string },
): Promise<DevSdkManifest | null> {
  const resolved = assertAbsolutePath(sdkDir, 'sdkDir');
  const dirInfo = await lstatOrNull(resolved);
  if (dirInfo === null) return null;
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `sdkDir "${resolved}" must be a real directory (not a symlink or file)`,
    );
  }
  const manifestPath = path.join(resolved, DEV_SDK_MANIFEST_FILENAME);
  const fileInfo = await lstatOrNull(manifestPath);
  if (fileInfo === null) return null;
  if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `dev-sdk manifest "${manifestPath}" must be a regular non-symlink file`,
    );
  }
  let rawText: string;
  try {
    rawText = await readBoundedRegularFile(manifestPath, MANIFEST_MAX_BYTES);
  } catch {
    // tolerates: unreadable or empty manifest file is reported as null to callers reading optional cache state.
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    // tolerates: malformed JSON in cache manifest is treated as invalid cache state (null).
    return null;
  }
  const parsed = DevSdkManifestSchema.safeParse(rawJson);
  if (!parsed.success) return null;
  if (
    options?.expectedPackage !== undefined &&
    parsed.data.package !== options.expectedPackage
  ) {
    return null;
  }
  if (devSdkManifestConsistencyError(resolved, parsed.data) !== null) {
    return null;
  }
  return parsed.data;
}

/** Verify that `tarballPath` is a regular non-symlink non-empty file matching `expectedSha256`. */
export async function verifyDevSdkTarballSha(
  tarballPath: string,
  expectedSha256: string,
): Promise<{
  readonly exists: boolean;
  readonly ok: boolean;
  readonly detail: string | null;
}> {
  const info = await lstatOrNull(tarballPath);
  if (info === null) {
    return { exists: false, ok: false, detail: `tarball does not exist: ${tarballPath}` };
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return {
      exists: true,
      ok: false,
      detail: `tarball is a symlink or non-regular file: ${tarballPath}`,
    };
  }
  let bytes: Buffer;
  try {
    bytes = await readBoundedRegularBytes(tarballPath, TARBALL_MAX_BYTES);
  } catch (cause) {
    return {
      exists: true,
      ok: false,
      detail: `tarball cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const actualSha256 = sha256Hex(bytes);
  if (actualSha256 !== expectedSha256) {
    return {
      exists: true,
      ok: false,
      detail: `tarball SHA-256 mismatch (expected ${expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`,
    };
  }
  return { exists: true, ok: true, detail: null };
}

async function rotateDevSdkTarballs(input: {
  readonly sdkDir: string;
  readonly packageName: string;
  readonly keepCount: number;
  readonly activeTarballFilename: string;
}): Promise<string[]> {
  const entries = await readdir(input.sdkDir, { withFileTypes: true });
  const candidates: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!isDevSdkTarballFilename(entry.name, input.packageName)) continue;
    if (entry.name === input.activeTarballFilename) continue;
    let entryStat: Awaited<ReturnType<typeof lstat>> | null;
    try {
      entryStat = await lstat(path.join(input.sdkDir, entry.name));
    } catch {
      // tolerates: entry deleted concurrently during rotation is skipped safely.
      continue;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) continue;
    candidates.push({ name: entry.name, mtimeMs: entryStat.mtimeMs });
  }
  candidates.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return right.name.localeCompare(left.name);
  });
  const keepOthers = Math.max(0, input.keepCount - 1);
  const toRemove = candidates.slice(keepOthers);
  const removed: string[] = [];
  for (const candidate of toRemove) {
    await unlink(path.join(input.sdkDir, candidate.name));
    removed.push(candidate.name);
  }
  return removed.sort();
}

/**
 * Publish a content-addressed local dev-SDK tarball and `current.json` atomically into `sdkDir`.
 *
 * When `force` is not set and an intact cached tarball + manifest already match `packageName`,
 * `sdkContentHash`, and `tarballSha256`, reuses the cached artifact without invoking `pack`.
 */
export async function publishDevSdk(
  input: PublishDevSdkInput,
): Promise<PublishDevSdkResult> {
  const sdkDir = assertAbsolutePath(input.sdkDir, 'sdkDir');
  const sourceDir = assertAbsolutePath(input.sourceDir, 'sourceDir');
  if (!DevSdkPackageNameSchema.safeParse(input.packageName).success) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `invalid packageName "${input.packageName}"`,
    );
  }
  if (input.head.trim().length === 0) {
    throw new DevSdkRefusal('dev-sdk-invalid-argument', 'head must not be empty');
  }
  const keepTarballs = input.keepTarballs ?? DEFAULT_DEV_SDK_KEEP_TARBALLS;
  if (!Number.isSafeInteger(keepTarballs) || keepTarballs < 1) {
    throw new DevSdkRefusal(
      'dev-sdk-invalid-argument',
      `keepTarballs must be a positive integer (received ${keepTarballs})`,
    );
  }

  await ensurePrivateDevSdkDir(sdkDir);
  const devVersion = formatDevSdkVersion(input.baseVersion, input.sdkContentHash);
  const tarballFilename = devSdkTarballFilename(input.packageName, devVersion);
  const tarballPath = path.join(sdkDir, tarballFilename);
  const manifestPath = path.join(sdkDir, DEV_SDK_MANIFEST_FILENAME);

  if (!input.force) {
    const existing = await readDevSdkManifest(sdkDir, {
      expectedPackage: input.packageName,
    });
    if (
      existing !== null &&
      existing.tarball === tarballPath &&
      existing.sdkContentHash === input.sdkContentHash &&
      existing.devVersion === devVersion
    ) {
      const intact = await verifyDevSdkTarballSha(tarballPath, existing.tarballSha256);
      if (intact.ok) {
        return { manifest: existing, reused: true, rotatedFiles: [] };
      }
    }
  }

  await assertNotSymlinkFile(tarballPath, 'tarball target');
  await assertNotSymlinkFile(manifestPath, 'manifest target');

  const tarballBytes = await withRunScratch(
    { prefix: 'devkit-dev-sdk', handleSignals: false },
    async (scratch) => {
      await chmod(scratch.root, 0o700);
      const packed = await input.pack({
        devVersion,
        baseVersion: input.baseVersion,
        sdkContentHash: input.sdkContentHash,
        stageDir: scratch.root,
      });
      if ('tarballBytes' in packed) {
        if (
          packed.tarballBytes.byteLength < 1 ||
          packed.tarballBytes.byteLength > TARBALL_MAX_BYTES
        ) {
          throw new DevSdkRefusal(
            'dev-sdk-pack-failed',
            `pack callback returned invalid tarball byte length (${packed.tarballBytes.byteLength})`,
          );
        }
        return Uint8Array.from(packed.tarballBytes);
      }
      const packedPath = assertAbsolutePath(packed.tarballPath, 'packed tarballPath');
      try {
        return Uint8Array.from(
          await readBoundedRegularBytes(packedPath, TARBALL_MAX_BYTES),
        );
      } catch (cause) {
        throw new DevSdkRefusal(
          'dev-sdk-pack-failed',
          `packed tarball "${packedPath}" is missing, empty, symlinked, or unreadable`,
          { cause },
        );
      }
    },
  );

  const tarballSha256 = sha256Hex(tarballBytes);
  await writeFileAtomic(tarballPath, tarballBytes, {
    mode: 0o600,
    durability: 'directory',
  });
  const manifest = DevSdkManifestSchema.parse({
    schemaVersion: DEV_SDK_MANIFEST_SCHEMA_VERSION,
    package: input.packageName,
    baseVersion: input.baseVersion,
    devVersion,
    sdkContentHash: input.sdkContentHash,
    head: input.head,
    tarball: tarballPath,
    tarballSha256,
    sourceDir,
    builtAt: (input.now ? input.now() : new Date()).toISOString(),
  });
  await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    durability: 'directory',
  });

  const rotatedFiles = await rotateDevSdkTarballs({
    sdkDir,
    packageName: input.packageName,
    keepCount: keepTarballs,
    activeTarballFilename: tarballFilename,
  });
  return { manifest, reused: false, rotatedFiles };
}

/**
 * Remove `current.json` and matching dev-SDK `.tgz` regular files from `sdkDir`.
 * Refuses symlinked `sdkDir` or `current.json`, and never deletes symlinks or unrelated files.
 */
export async function clearDevSdk(input: {
  readonly sdkDir: string;
  readonly packageName?: string;
}): Promise<ClearDevSdkResult> {
  const sdkDir = assertAbsolutePath(input.sdkDir, 'sdkDir');
  const dirInfo = await lstatOrNull(sdkDir);
  if (dirInfo === null) return { removedFiles: [] };
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new DevSdkRefusal(
      'dev-sdk-unsafe-path',
      `sdkDir "${sdkDir}" must be a real directory (not a symlink or file)`,
    );
  }
  const removedFiles: string[] = [];
  const manifestPath = path.join(sdkDir, DEV_SDK_MANIFEST_FILENAME);
  const manifestInfo = await lstatOrNull(manifestPath);
  if (manifestInfo !== null) {
    if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile()) {
      throw new DevSdkRefusal(
        'dev-sdk-unsafe-path',
        `${DEV_SDK_MANIFEST_FILENAME} must be a regular non-symlink file`,
      );
    }
    const existing = await readDevSdkManifest(sdkDir);
    if (
      input.packageName === undefined ||
      existing === null ||
      existing.package === input.packageName
    ) {
      await unlink(manifestPath);
      removedFiles.push(DEV_SDK_MANIFEST_FILENAME);
    }
  }
  const entries = await readdir(sdkDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!isDevSdkTarballFilename(entry.name, input.packageName)) continue;
    await unlink(path.join(sdkDir, entry.name));
    removedFiles.push(entry.name);
  }
  return { removedFiles: removedFiles.sort() };
}
