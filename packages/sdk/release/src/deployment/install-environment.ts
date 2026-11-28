import { constants } from 'node:fs';
import { open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import {
  isMissing,
  lstatOrNull,
  mkdirExactMode,
  orNullWhenAbsent,
} from '../../../src/index.ts';
import {
  PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES,
  validatePrivateRuntimeEnvironmentContent,
} from '../engine/env.ts';

export interface DeploymentInstallEnvironmentInput {
  readonly targetPath: string;
  readonly bytes: Uint8Array;
}

export interface ProvisionedDeploymentEnvironment {
  readonly hadPrior: boolean;
  readonly priorBytes: Uint8Array | null;
  readonly backupPath: string | null;
  readonly restore: () => Promise<void>;
}

interface EnvironmentStdinStream {
  readonly isTTY?: boolean;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | string>;
}

/**
 * Read bounded environment bytes from a piped stdin stream.
 * Refuses interactive TTY streams and inputs larger than `maxBytes`.
 */
export async function readBoundedEnvironmentStdin(
  stream: EnvironmentStdinStream = process.stdin,
  options: { readonly maxBytes?: number; readonly sourceLabel?: string } = {},
): Promise<Uint8Array> {
  const maxBytes = options.maxBytes ?? PRIVATE_RUNTIME_ENVIRONMENT_MAX_BYTES;
  const sourceLabel = options.sourceLabel ?? 'environment stdin';
  if (stream.isTTY) {
    throw new Error(
      `environment-stdin-tty-refused: ${sourceLabel} requires piped stdin, not an interactive terminal`,
    );
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  const encoder = new TextEncoder();
  for await (const rawChunk of stream) {
    const chunk =
      typeof rawChunk === 'string' ? encoder.encode(rawChunk) : new Uint8Array(rawChunk);
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error(
        `environment-stdin-too-large: ${sourceLabel} exceeds ${maxBytes} bytes`,
      );
    }
    chunks.push(chunk);
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function resolveThroughExistingAncestor(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if (!isMissing(error)) throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

async function findNearestExistingDirectory(
  directory: string,
): Promise<{ path: string; mode: number }> {
  let current = directory;
  for (;;) {
    const entry = await lstatOrNull(current);
    if (entry !== null) {
      if (entry.isSymbolicLink()) {
        throw new Error(
          `deployment-install-environment-path-symlink: ${current} must not be a symbolic link`,
        );
      }
      if (!entry.isDirectory()) {
        throw new Error(
          `deployment-install-environment-parent-not-directory: ${current} is not a directory`,
        );
      }
      return { path: current, mode: entry.mode };
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(
        `deployment-install-environment-parent-missing: ${directory} has no existing ancestor`,
      );
    }
    current = parent;
  }
}

/**
 * Verify that `targetPath` matches `declaredPath`, has no symlink target or ancestor,
 * is not a non-regular file, does not sit inside a world-writable directory, and if
 * already present is owned by the current effective UID.
 */
export async function assertDeploymentInstallEnvironmentPath(input: {
  readonly targetPath: string;
  readonly declaredPath: string;
}): Promise<void> {
  const resolvedTarget = path.resolve(input.targetPath);
  const resolvedDeclared = path.resolve(input.declaredPath);
  if (resolvedTarget !== resolvedDeclared) {
    throw new Error(
      `deployment-install-environment-path-mismatch: ${resolvedTarget} does not match declared environment file ${resolvedDeclared}`,
    );
  }

  const existing = await lstatOrNull(resolvedTarget);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(
        `deployment-install-environment-path-symlink: ${resolvedTarget} must not be a symbolic link`,
      );
    }
    if (!existing.isFile()) {
      throw new Error(
        `deployment-install-environment-path-not-regular: ${resolvedTarget} must be a regular file`,
      );
    }
    const euid = process.geteuid?.();
    if (euid !== undefined && existing.uid !== euid) {
      throw new Error(
        `deployment-install-environment-owner-mismatch: ${resolvedTarget} is owned by uid ${existing.uid}, expected ${euid}`,
      );
    }
  }

  const canonical = await resolveThroughExistingAncestor(resolvedTarget);
  if (canonical !== resolvedTarget) {
    throw new Error(
      `deployment-install-environment-path-not-canonical: ${resolvedTarget} reaches its path through a symbolic link and resolves to ${canonical}`,
    );
  }

  const nearestParent = await findNearestExistingDirectory(path.dirname(resolvedTarget));
  if ((nearestParent.mode & 0o002) !== 0) {
    throw new Error(
      `deployment-install-environment-parent-world-writable: ${nearestParent.path} is world-writable`,
    );
  }
}

async function readPriorEnvironmentFile(targetPath: string): Promise<Uint8Array | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(
        `deployment-install-environment-path-not-regular: ${targetPath} must be a regular file`,
      );
    }
    const euid = process.geteuid?.();
    if (euid !== undefined && stats.uid !== euid) {
      throw new Error(
        `deployment-install-environment-owner-mismatch: ${targetPath} is owned by uid ${stats.uid}, expected ${euid}`,
      );
    }
    const buffer = await handle.readFile();
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } finally {
    await handle.close();
  }
}

async function assertPrivateBackupDirectory(directory: string): Promise<void> {
  const resolved = path.resolve(directory);
  const existing = await lstatOrNull(resolved);
  if (existing !== null) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(
        `deployment-install-environment-backup-dir-invalid: ${resolved} must be a real directory`,
      );
    }
    const euid = process.geteuid?.();
    if (euid !== undefined && existing.uid !== euid) {
      throw new Error(
        `deployment-install-environment-backup-dir-owner-mismatch: ${resolved} is owned by uid ${existing.uid}, expected ${euid}`,
      );
    }
    if ((existing.mode & 0o077) !== 0) {
      throw new Error(
        `deployment-install-environment-backup-dir-mode-invalid: ${resolved} must not be group- or world-accessible`,
      );
    }
  }
  const canonical = await resolveThroughExistingAncestor(resolved);
  if (canonical !== resolved) {
    throw new Error(
      `deployment-install-environment-backup-dir-not-canonical: ${resolved} resolves through a symbolic link to ${canonical}`,
    );
  }
}

function backupTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Re-verify digest, path safety and dotenv syntax under the deploy lock, back up any
 * existing environment file at mode `0o600`, and atomically publish the new environment
 * file at mode `0o600`. Returns a `restore()` callback for rollback on activation failure.
 */
export async function provisionDeploymentEnvironment(input: {
  readonly runtimeRoot: string;
  readonly targetPath: string;
  readonly declaredPath: string;
  readonly bytes: Uint8Array;
  readonly expectedSha256: string;
  readonly invocationId: string;
}): Promise<ProvisionedDeploymentEnvironment> {
  if (sha256Hex(input.bytes) !== input.expectedSha256) {
    throw new Error('deployment-install-environment-digest-mismatch');
  }
  await assertDeploymentInstallEnvironmentPath({
    targetPath: input.targetPath,
    declaredPath: input.declaredPath,
  });
  validatePrivateRuntimeEnvironmentContent(input.bytes, 'deployment-install environment');

  const resolvedTarget = path.resolve(input.targetPath);
  const parentDir = path.dirname(resolvedTarget);
  await mkdirExactMode(parentDir, { mode: 0o750, recursive: true });

  const priorBytes = await readPriorEnvironmentFile(resolvedTarget);
  let backupPath: string | null = null;
  if (priorBytes !== null) {
    const resolvedRuntimeRoot = path.resolve(input.runtimeRoot);
    const runtimeStateDir = path.join(resolvedRuntimeRoot, 'state', 'runtime');
    const backupDir = path.join(runtimeStateDir, 'environment-backups');
    await assertPrivateBackupDirectory(backupDir);
    await mkdirExactMode(runtimeStateDir, { mode: 0o750, recursive: true });
    await mkdirExactMode(backupDir, { mode: 0o700, recursive: true });
    backupPath = path.join(backupDir, `${backupTimestamp()}-${input.invocationId}.env`);
    await writeFileAtomic(backupPath, priorBytes, {
      mode: 0o600,
      replace: false,
      durability: 'directory',
    });
  }

  await writeFileAtomic(resolvedTarget, input.bytes, {
    mode: 0o600,
    replace: true,
    durability: 'directory',
  });

  const restore = async (): Promise<void> => {
    if (priorBytes !== null) {
      await writeFileAtomic(resolvedTarget, priorBytes, {
        mode: 0o600,
        replace: true,
        durability: 'directory',
      });
    } else {
      await orNullWhenAbsent(() => unlink(resolvedTarget));
    }
  };

  return {
    hadPrior: priorBytes !== null,
    priorBytes,
    backupPath,
    restore,
  };
}
