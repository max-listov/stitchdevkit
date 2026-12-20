import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import { verifyDevStandExecutable } from '../dev-stand/executable.ts';
import {
  assertRootForSystemUnitDir,
  assertSupportedHost,
  type DevStandHostDriver,
  type DevStandResolvedIdentity,
} from '../dev-stand/host-driver.ts';
import {
  canPosixIdentityExecute,
  canPosixIdentityRead,
  type PosixAccessIdentity,
} from '../dev-stand/ownership.ts';
import { QuickRunRefusal } from './contract.ts';

/** Guard quick-run host operations against platforms without Linux systemd or macOS launchd. */
export function assertQuickRunSupportedHost(
  driver: DevStandHostDriver,
  command: string,
): void {
  try {
    assertSupportedHost(driver, command);
  } catch (error) {
    if (error instanceof DevStandRunnerRefusal) {
      throw new QuickRunRefusal(
        'quick-run-linux-required',
        `devkit process ${command} requires Linux systemd or macOS launchd (current platform: ${driver.platform})`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** Fail fast when mutating `/etc/systemd/system` without root privileges. */
export function assertQuickRunRootForSystemUnitDir(
  driver: DevStandHostDriver,
  command: string,
): void {
  try {
    assertRootForSystemUnitDir(driver, command);
  } catch (error) {
    if (error instanceof DevStandRunnerRefusal) {
      throw new QuickRunRefusal(
        'quick-run-root-required',
        `devkit process ${command} requires root privileges to manage units in ${driver.systemdUnitDir}; re-run with sudo`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function verifyDirectoryAncestorsTraversable(
  absoluteDir: string,
  identity: PosixAccessIdentity,
  label: string,
  code:
    | 'quick-run-cwd-invalid'
    | 'quick-run-command-invalid'
    | 'quick-run-env-file-unsafe',
): Promise<void> {
  if (identity.uid <= 0) return;
  const dirs: string[] = [];
  for (let current = absoluteDir; ; current = path.dirname(current)) {
    dirs.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
  }
  dirs.reverse();
  for (const dir of dirs) {
    let dirStat: Awaited<ReturnType<typeof stat>>;
    try {
      dirStat = await stat(dir);
    } catch (error) {
      throw new QuickRunRefusal(
        code,
        `directory "${dir}" on ${label} path cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!canPosixIdentityExecute(dirStat, identity)) {
      throw new QuickRunRefusal(
        code,
        `directory "${dir}" on ${label} path is not traversable by target uid=${identity.uid} gid=${identity.gid}`,
      );
    }
  }
}

/** Resolve and validate the working directory before looking up identity or rendering a unit. */
export async function resolveQuickRunCwd(rawCwd: string): Promise<string> {
  const resolved = path.resolve(rawCwd);
  let canonical: string;
  try {
    canonical = await realpath(resolved);
  } catch (error) {
    throw new QuickRunRefusal(
      'quick-run-cwd-invalid',
      `working directory "${resolved}" does not exist or cannot be resolved`,
      { cause: error },
    );
  }
  const cwdStat = await stat(canonical);
  if (!cwdStat.isDirectory()) {
    throw new QuickRunRefusal(
      'quick-run-cwd-invalid',
      `working directory "${canonical}" is not a directory`,
    );
  }
  return canonical;
}

/** Verify the resolved working directory is traversable by the target POSIX account. */
export async function verifyQuickRunCwdAccess(
  canonicalCwd: string,
  identity: PosixAccessIdentity,
): Promise<void> {
  await verifyDirectoryAncestorsTraversable(
    canonicalCwd,
    identity,
    'working directory',
    'quick-run-cwd-invalid',
  );
}

/** Resolve and verify the target executable via `dev-stand/executable.ts` without duplicating PATH logic. */
export async function verifyQuickRunExecutable(input: {
  declared: string;
  canonicalCwd: string;
  bunPath?: string;
  preferredBinDirs?: readonly string[];
  driver: DevStandHostDriver;
  identity: DevStandResolvedIdentity;
}): Promise<string> {
  try {
    return await verifyDevStandExecutable({
      declared: input.declared,
      canonicalRepoRoot: input.canonicalCwd,
      ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
      which: input.driver.which,
      ...(input.driver.whichAll !== undefined ? { whichAll: input.driver.whichAll } : {}),
      ...(input.preferredBinDirs !== undefined
        ? { preferredBinDirs: input.preferredBinDirs }
        : {}),
      identity: input.identity,
    });
  } catch (error) {
    if (error instanceof DevStandRunnerRefusal) {
      throw new QuickRunRefusal('quick-run-executable-unsafe', error.message, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Verify a local JS/TS script argument exists as a readable regular file for the target identity. */
export async function verifyQuickRunScriptFile(input: {
  canonicalCwd: string;
  scriptTarget: string;
  identity: PosixAccessIdentity;
}): Promise<string> {
  const candidate = path.resolve(input.canonicalCwd, input.scriptTarget);
  let canonicalScript: string;
  try {
    canonicalScript = await realpath(candidate);
  } catch (error) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `script "${input.scriptTarget}" (resolved: ${candidate}) does not exist or cannot be resolved`,
      { cause: error },
    );
  }
  const fileStat = await stat(canonicalScript);
  if (!fileStat.isFile()) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `script "${input.scriptTarget}" (${canonicalScript}) must be a regular file`,
    );
  }
  await verifyDirectoryAncestorsTraversable(
    path.dirname(canonicalScript),
    input.identity,
    `script "${input.scriptTarget}"`,
    'quick-run-command-invalid',
  );
  if (input.identity.uid >= 0 && !canPosixIdentityRead(fileStat, input.identity)) {
    throw new QuickRunRefusal(
      'quick-run-command-invalid',
      `script "${input.scriptTarget}" (${canonicalScript}) is not readable by target uid=${input.identity.uid} gid=${input.identity.gid}`,
    );
  }
  return canonicalScript;
}

/**
 * Verify an explicit `--env-file` exists as a regular non-symlink file readable by the target user.
 * Fails closed when absent, symlinked, non-regular, or unreadable by the target account.
 */
export async function verifyQuickRunEnvFile(input: {
  canonicalCwd: string;
  rawEnvFile: string;
  identity: PosixAccessIdentity;
}): Promise<string> {
  const candidate = path.resolve(input.canonicalCwd, input.rawEnvFile);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) {
      throw new QuickRunRefusal(
        'quick-run-env-file-unsafe',
        `env file "${input.rawEnvFile}" (${candidate}) does not exist`,
        { cause: error },
      );
    }
    if (errnoCodeOf(error) === 'ELOOP') {
      throw new QuickRunRefusal(
        'quick-run-env-file-unsafe',
        `env file "${input.rawEnvFile}" is a symbolic link; refusing to pass a symlinked EnvironmentFile to systemd`,
        { cause: error },
      );
    }
    throw new QuickRunRefusal(
      'quick-run-env-file-unsafe',
      `env file "${input.rawEnvFile}" could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new QuickRunRefusal(
        'quick-run-env-file-unsafe',
        `env file "${input.rawEnvFile}" must be a regular file`,
      );
    }
    const realParent = await realpath(path.dirname(candidate));
    const canonicalPath = path.join(realParent, path.basename(candidate));
    await verifyDirectoryAncestorsTraversable(
      realParent,
      input.identity,
      `env file "${input.rawEnvFile}"`,
      'quick-run-env-file-unsafe',
    );
    if (input.identity.uid >= 0 && !canPosixIdentityRead(fileStat, input.identity)) {
      throw new QuickRunRefusal(
        'quick-run-env-file-unsafe',
        `env file "${input.rawEnvFile}" (${canonicalPath}) is not readable by target uid=${input.identity.uid} gid=${input.identity.gid}`,
      );
    }
    return canonicalPath;
  } finally {
    await handle.close();
  }
}
