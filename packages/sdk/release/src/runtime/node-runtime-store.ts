import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, chown, open, realpath, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createSha256Hasher } from '../../../src/canonical-json.ts';
import { fileSha256 } from '../../../src/file-sha256.ts';
import {
  ignoreMissing,
  isMissing,
  lstatOrNull,
  mkdirExactMode,
} from '../../../src/index.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { withNodeStateLock } from '../node/state-lock.ts';

/**
 * Node-wide immutable store of Bun runtime binaries used by managed releases.
 *
 * Each installed binary lives at `<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`,
 * installed atomically via a sibling staging directory and verified by full SHA-256.
 * Because releases point their systemd `ExecStart` here instead of the ambient host
 * `bun` on `PATH`, upgrading the host Bun leaves running releases untouched and rolling
 * back restores the exact Bun binary the earlier release was gated with.
 */

const NODE_RUNTIME_DIRECTORY_MODE = 0o755;
const NODE_RUNTIME_BINARY_MODE = 0o755;
const NODE_STATE_ROOT_TRAVERSE_MODE = 0o751;
const COPY_BUFFER_BYTES = 4 * 1024 * 1024;
const RUNTIME_VERSION_PATTERN = /^[A-Za-z0-9._-]+$/;
const RUNTIME_ID_PATTERN = /^bun-([A-Za-z0-9._-]+)-([0-9a-f]{12})$/;

interface ParsedNodeRuntimeId {
  id: string;
  version: string;
  sha12: string;
}

interface InstalledNodeBunRuntime {
  id: string;
  version: string;
  sha256: string;
  executable: string;
  installed: boolean;
}

function isRunningAsRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

export function nodeRuntimesDirectory(nodeStateRoot: string): string {
  return path.join(path.resolve(nodeStateRoot), 'runtimes');
}

function nodeRuntimeId(version: string, sha256: string): string {
  if (
    !RUNTIME_VERSION_PATTERN.test(version) ||
    version === '.' ||
    version === '..' ||
    version.includes('..')
  ) {
    throw new Error(`node-runtime-version-invalid: unsupported Bun version "${version}"`);
  }
  const digest = Sha256HexSchema.parse(sha256);
  return `bun-${version}-${digest.slice(0, 12)}`;
}

export function parseNodeRuntimeId(id: string): ParsedNodeRuntimeId | null {
  const match = RUNTIME_ID_PATTERN.exec(id);
  if (!match) return null;
  const version = match[1];
  const sha12 = match[2];
  if (
    !version ||
    !sha12 ||
    version === '.' ||
    version === '..' ||
    version.includes('..')
  ) {
    return null;
  }
  return { id, version, sha12 };
}

export function nodeRuntimeExecutablePath(runtimesDirectory: string, id: string): string {
  return path.join(runtimesDirectory, id, 'bun');
}

export function parseNodeRuntimeExecutablePath(
  executable: string,
  runtimesDirectories: readonly string[],
): ParsedNodeRuntimeId | null {
  const resolved = path.resolve(executable);
  if (path.basename(resolved) !== 'bun') return null;
  const versionDirectory = path.dirname(resolved);
  const parentDirectory = path.dirname(versionDirectory);
  if (
    !runtimesDirectories.some((candidate) => path.resolve(candidate) === parentDirectory)
  ) {
    return null;
  }
  return parseNodeRuntimeId(path.basename(versionDirectory));
}

/**
 * Strictly verifies an installed launcher binary on disk against its sealed SHA-256.
 * Refuses missing files, symlinks/non-regular entries, and byte tampering by name.
 */
export async function verifyInstalledNodeRuntimeLauncher(input: {
  executable: string;
  expectedSha256: string;
  subject?: string;
}): Promise<string> {
  const expected = Sha256HexSchema.parse(input.expectedSha256);
  const label = input.subject ? `${input.subject}: ` : '';
  const entry = await lstatOrNull(input.executable);
  if (entry === null) {
    throw new Error(
      `runtime-generation-launcher-missing: ${label}launcher does not exist on disk: ${input.executable}`,
    );
  }
  if (!entry.isFile()) {
    throw new Error(
      `runtime-generation-launcher-invalid: ${label}launcher is not a regular file: ${input.executable}`,
    );
  }
  let observed: string;
  try {
    observed = await fileSha256(input.executable);
  } catch (error) {
    if (isMissing(error)) {
      throw new Error(
        `runtime-generation-launcher-missing: ${label}launcher does not exist on disk: ${input.executable}`,
        { cause: error },
      );
    }
    const code =
      error instanceof Error && 'code' in error ? String(error.code) : undefined;
    if (code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') {
      throw new Error(
        `runtime-generation-launcher-invalid: ${label}launcher is not a regular file: ${input.executable}`,
        { cause: error },
      );
    }
    throw new Error(
      `runtime-generation-launcher-unreadable: ${label}could not hash launcher ${input.executable}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (observed !== expected) {
    throw new Error(
      `runtime-generation-launcher-digest-mismatch: ${label}launcher digest differs at ${input.executable} (expected ${expected}, observed ${observed})`,
    );
  }
  return observed;
}

async function ensureNodeStateRootTraversable(stateRoot: string): Promise<void> {
  await mkdirExactMode(stateRoot, {
    mode: NODE_STATE_ROOT_TRAVERSE_MODE,
    recursive: true,
  });
  const metadata = await stat(stateRoot);
  if (!metadata.isDirectory()) {
    throw new Error(
      `node-runtime-store-invalid: state root is not a directory: ${stateRoot}`,
    );
  }
  if ((metadata.mode & 0o001) === 0) {
    await chmod(stateRoot, (metadata.mode & 0o7777) | 0o001);
  }
}

async function ensureDirectoryAccess(directory: string): Promise<void> {
  await chmod(directory, NODE_RUNTIME_DIRECTORY_MODE);
  if (isRunningAsRoot()) await chown(directory, 0, 0);
}

async function copyAndHashBinary(
  sourceFile: string,
  destinationFile: string,
): Promise<string> {
  const input = await open(
    sourceFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await input.stat();
    if (!metadata.isFile()) {
      throw new Error(
        `node-runtime-source-invalid: source binary is not a regular file: ${sourceFile}`,
      );
    }
    const output = await open(
      destinationFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const hash = createSha256Hasher();
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      let readOffset = 0;
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, readOffset);
        if (bytesRead === 0) break;
        const slice = buffer.subarray(0, bytesRead);
        hash.update(slice);
        let writtenOffset = 0;
        while (writtenOffset < bytesRead) {
          const { bytesWritten } = await output.write(
            slice,
            writtenOffset,
            bytesRead - writtenOffset,
          );
          if (bytesWritten <= 0) {
            throw new Error(
              `node-runtime-install-write-short: short write to ${destinationFile}`,
            );
          }
          writtenOffset += bytesWritten;
        }
        readOffset += bytesRead;
      }
      await output.chmod(NODE_RUNTIME_BINARY_MODE);
      if (isRunningAsRoot()) await output.chown(0, 0);
      await output.sync();
      return hash.digestHex();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function verifyExistingEntry(input: {
  id: string;
  versionDirectory: string;
  targetFile: string;
  expectedSha256: string;
}): Promise<void> {
  const dirStat = await lstatOrNull(input.versionDirectory);
  if (!dirStat?.isDirectory()) {
    throw new Error(
      `node-runtime-store-corrupt: runtime slot ${input.id} is not a directory: ${input.versionDirectory}`,
    );
  }
  const binaryStat = await lstatOrNull(input.targetFile);
  if (!binaryStat?.isFile()) {
    throw new Error(
      `node-runtime-store-corrupt: runtime slot ${input.id} is missing a regular binary at ${input.targetFile}`,
    );
  }
  const existingSha256 = await fileSha256(input.targetFile);
  if (existingSha256 !== input.expectedSha256) {
    throw new Error(
      `node-runtime-store-corrupt: installed runtime ${input.id} at ${input.targetFile} has digest ${existingSha256}, expected ${input.expectedSha256}`,
    );
  }
  await ensureDirectoryAccess(input.versionDirectory);
  await chmod(input.targetFile, NODE_RUNTIME_BINARY_MODE);
  if (isRunningAsRoot()) await chown(input.targetFile, 0, 0);
}

/**
 * Installs a Bun binary into `<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`.
 *
 * Idempotent when the same digest is already installed and intact. Refuses if the
 * source digest does not match `expectedSha256`, or if an existing entry at the
 * same slot is tampered, symlinked, or missing its binary.
 */
export async function installNodeBunRuntime(input: {
  nodeStateRoot: string;
  sourceExecutable?: string;
  version?: string;
  expectedSha256?: string;
}): Promise<InstalledNodeBunRuntime> {
  const stateRoot = path.resolve(input.nodeStateRoot);
  const version = input.version ?? Bun.version;
  const sourceExecutable = input.sourceExecutable ?? process.execPath;
  let resolvedSource: string;
  try {
    resolvedSource = await realpath(sourceExecutable);
  } catch (error) {
    throw new Error(
      `node-runtime-source-missing: Bun binary could not be resolved from ${sourceExecutable}`,
      { cause: error },
    );
  }
  const sourceSha256 = await fileSha256(resolvedSource);
  if (input.expectedSha256 !== undefined) {
    const expected = Sha256HexSchema.parse(input.expectedSha256);
    if (sourceSha256 !== expected) {
      throw new Error(
        `node-runtime-source-digest-mismatch: source ${resolvedSource} has digest ${sourceSha256}, expected ${expected}`,
      );
    }
  }
  const id = nodeRuntimeId(version, sourceSha256);
  await ensureNodeStateRootTraversable(stateRoot);

  return withNodeStateLock({ stateRoot, name: 'runtimes' }, async () => {
    const runtimesDir = nodeRuntimesDirectory(stateRoot);
    await mkdirExactMode(runtimesDir, {
      mode: NODE_RUNTIME_DIRECTORY_MODE,
      recursive: true,
    });
    await ensureDirectoryAccess(runtimesDir);
    const canonicalRuntimesDir = await realpath(runtimesDir);
    const versionDirectory = path.join(canonicalRuntimesDir, id);
    const targetFile = nodeRuntimeExecutablePath(canonicalRuntimesDir, id);

    const existing = await lstatOrNull(versionDirectory);
    if (existing !== null) {
      await verifyExistingEntry({
        id,
        versionDirectory,
        targetFile,
        expectedSha256: sourceSha256,
      });
      return {
        id,
        version,
        sha256: sourceSha256,
        executable: targetFile,
        installed: false,
      };
    }

    const stagingDirectory = path.join(
      canonicalRuntimesDir,
      `.install-${id}-${process.pid}-${randomUUID()}`,
    );
    await mkdirExactMode(stagingDirectory, {
      mode: NODE_RUNTIME_DIRECTORY_MODE,
      recursive: false,
    });
    try {
      await ensureDirectoryAccess(stagingDirectory);
      const stagedBinary = nodeRuntimeExecutablePath(
        canonicalRuntimesDir,
        path.basename(stagingDirectory),
      );
      const copiedSha256 = await copyAndHashBinary(resolvedSource, stagedBinary);
      if (copiedSha256 !== sourceSha256) {
        throw new Error(
          `node-runtime-source-changed: source ${resolvedSource} changed while installing (expected ${sourceSha256}, copied ${copiedSha256})`,
        );
      }
      await syncDirectory(stagingDirectory);
      await rename(stagingDirectory, versionDirectory);
      await syncDirectory(canonicalRuntimesDir);
      return {
        id,
        version,
        sha256: sourceSha256,
        executable: targetFile,
        installed: true,
      };
    } catch (error) {
      await rm(stagingDirectory, { recursive: true, force: true }).catch(
        ignoreMissing('staging node runtime directory'),
      );
      throw error;
    }
  });
}
