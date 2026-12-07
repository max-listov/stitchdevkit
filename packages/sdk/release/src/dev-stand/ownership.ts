import { constants, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull, readdirOrEmpty } from '../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';
import { DevStandRunnerRefusal, isForbiddenShellExecutable } from './contract.ts';
import { parseDevStandOwnership } from './render.ts';

const MAX_SYSTEMD_UNIT_BYTES = 1_048_576;

/** Target POSIX identity checked against file/directory DAC permissions during `apply`. */
export interface PosixAccessIdentity {
  uid: number;
  gid: number;
  supplementaryGids?: readonly number[];
}

type BoundedNoFollowRead =
  | { status: 'absent' }
  | { status: 'present'; bytes: Uint8Array; stat: Stats }
  | {
      status: 'refused';
      reason: 'symlink' | 'not-regular-file' | 'too-large' | 'io-error';
      detail: string;
    };

/** Unit file found in the systemd directory that belongs to this stand+checkout but an obsolete role. */
export interface StaleDevStandUnit {
  unit: string;
  roleId: string;
  path: string;
}

interface HostUnitShadowCheckSnapshot {
  loadState: string;
  fragmentPath: string;
}

/**
 * Open an existing unit or slice file strictly with `O_RDONLY | O_NOFOLLOW`.
 * Only `ENOENT` maps to `'absent'`; symlinks (`ELOOP`, including masked `/dev/null` links),
 * non-regular files, and files exceeding 1 MiB fail closed as `'refused'`.
 */
export async function readBoundedRegularFileNoFollow(
  target: string,
): Promise<BoundedNoFollowRead> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) return { status: 'absent' };
    if (errnoCodeOf(error) === 'ELOOP') {
      return {
        status: 'refused',
        reason: 'symlink',
        detail: `${target} is a symbolic link or masked unit`,
      };
    }
    return {
      status: 'refused',
      reason: 'io-error',
      detail: `${target} could not be opened: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      return {
        status: 'refused',
        reason: 'not-regular-file',
        detail: `${target} is not a regular file`,
      };
    }
    if (fileStat.size > MAX_SYSTEMD_UNIT_BYTES) {
      return {
        status: 'refused',
        reason: 'too-large',
        detail: `${target} exceeds ${MAX_SYSTEMD_UNIT_BYTES} bytes`,
      };
    }
    return { status: 'present', bytes: await handle.readFile(), stat: fileStat };
  } finally {
    await handle.close();
  }
}

/**
 * Verify that an existing unit file's `[X-StitchDevKit-DevStand]` section matches ALL THREE
 * ownership markers (`Id`, `Role`, and canonical `Root`) before any overwrite or deletion.
 */
export function verifyDevStandOwnership(input: {
  unitPath: string;
  declarationId: string;
  roleId: string;
  canonicalRepoRoot: string;
  bytes: Uint8Array;
}): void {
  const parsed = parseDevStandOwnership(input.bytes);
  if (parsed === null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `${input.unitPath} already exists and has no valid [X-StitchDevKit-DevStand] ownership section`,
    );
  }
  if (
    parsed.id !== input.declarationId ||
    parsed.role !== input.roleId ||
    parsed.root !== input.canonicalRepoRoot
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-ownership-refused',
      `${input.unitPath} is owned by stand="${parsed.id}" role="${parsed.role}" root="${parsed.root}", not stand="${input.declarationId}" role="${input.roleId}" root="${input.canonicalRepoRoot}"`,
    );
  }
}

/**
 * Refuse creating a new unit in `systemdUnitDir` if a vendor or host unit with the same name
 * already exists in `/run`, `/usr/lib`, `/lib`, or systemd's loaded unit table.
 */
export async function verifyNoHostUnitShadowing(input: {
  unit: string;
  systemdUnitDir: string;
  vendorUnitDirs: readonly string[];
  showUnit: (unit: string) => Promise<HostUnitShadowCheckSnapshot | null>;
}): Promise<void> {
  for (const vendorDir of input.vendorUnitDirs) {
    const candidate = path.join(vendorDir, input.unit);
    const existing = await lstatOrNull(candidate);
    if (existing !== null) {
      throw new DevStandRunnerRefusal(
        'dev-stand-unit-shadows-host-unit',
        `${input.unit} already exists in ${vendorDir}; refusing to shadow an existing host or vendor unit`,
      );
    }
  }
  const snapshot = await input.showUnit(input.unit);
  if (snapshot === null) return;
  const expectedPath = path.join(input.systemdUnitDir, input.unit);
  const loadedElsewhere =
    snapshot.loadState !== 'not-found' ||
    (snapshot.fragmentPath.length > 0 && snapshot.fragmentPath !== expectedPath);
  if (loadedElsewhere) {
    throw new DevStandRunnerRefusal(
      'dev-stand-unit-shadows-host-unit',
      `${input.unit} is already registered with systemd (LoadState=${snapshot.loadState}, FragmentPath=${snapshot.fragmentPath || 'none'}); refusing to shadow a host unit`,
    );
  }
}

function canPosixIdentityAccess(
  fileStat: Pick<Stats, 'uid' | 'gid' | 'mode'>,
  identity: PosixAccessIdentity,
  bits: { user: number; group: number; other: number },
): boolean {
  if (identity.uid === 0) return true;
  if (fileStat.uid === identity.uid) return (fileStat.mode & bits.user) !== 0;
  const inGroup =
    fileStat.gid === identity.gid ||
    (identity.supplementaryGids?.includes(fileStat.gid) ?? false);
  if (inGroup) return (fileStat.mode & bits.group) !== 0;
  return (fileStat.mode & bits.other) !== 0;
}

function canPosixIdentityRead(
  fileStat: Pick<Stats, 'uid' | 'gid' | 'mode'>,
  identity: PosixAccessIdentity,
): boolean {
  return canPosixIdentityAccess(fileStat, identity, {
    user: 0o400,
    group: 0o040,
    other: 0o004,
  });
}

function canPosixIdentityExecute(
  fileStat: Pick<Stats, 'uid' | 'gid' | 'mode'>,
  identity: PosixAccessIdentity,
): boolean {
  return canPosixIdentityAccess(fileStat, identity, {
    user: 0o100,
    group: 0o010,
    other: 0o001,
  });
}

function isInsideRoot(canonicalRoot: string, candidate: string): boolean {
  return (
    candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}${path.sep}`)
  );
}

async function verifyAbsentEnvFileAncestors(
  canonicalRepoRoot: string,
  relativeEnvFile: string,
  absolutePath: string,
): Promise<void> {
  for (
    let current = path.dirname(absolutePath);
    current !== canonicalRepoRoot && isInsideRoot(canonicalRepoRoot, current);
    current = path.dirname(current)
  ) {
    try {
      const entryStat = await lstatOrNull(current);
      if (entryStat === null) continue;
      const realAncestor = await realpath(current);
      if (!isInsideRoot(canonicalRepoRoot, realAncestor)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-env-file-unsafe',
          `envFile "${relativeEnvFile}" ancestor "${current}" resolves outside repository root (${realAncestor})`,
        );
      }
    } catch (error) {
      if (error instanceof DevStandRunnerRefusal) throw error;
      throw new DevStandRunnerRefusal(
        'dev-stand-env-file-unsafe',
        `envFile "${relativeEnvFile}" ancestor "${current}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

/**
 * Guard against systemd (running as root) reading a symlinked or root-only secret file via
 * `EnvironmentFile=`. Absent `.env` files are allowed because `EnvironmentFile=-...` is optional.
 */
export async function verifyDevStandEnvFile(input: {
  canonicalRepoRoot: string;
  relativeEnvFile: string;
  identity: PosixAccessIdentity;
}): Promise<{ status: 'absent' | 'verified'; absolutePath: string }> {
  const absolutePath = path.join(input.canonicalRepoRoot, input.relativeEnvFile);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error)) {
      await verifyAbsentEnvFileAncestors(
        input.canonicalRepoRoot,
        input.relativeEnvFile,
        absolutePath,
      );
      return { status: 'absent', absolutePath };
    }
    if (errnoCodeOf(error) === 'ELOOP') {
      throw new DevStandRunnerRefusal(
        'dev-stand-env-file-unsafe',
        `envFile "${input.relativeEnvFile}" is a symbolic link; refusing to pass a symlinked EnvironmentFile to systemd`,
        { cause: error },
      );
    }
    throw new DevStandRunnerRefusal(
      'dev-stand-env-file-unsafe',
      `envFile "${input.relativeEnvFile}" could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new DevStandRunnerRefusal(
        'dev-stand-env-file-unsafe',
        `envFile "${input.relativeEnvFile}" must be a regular file`,
      );
    }
    const realParent = await realpath(path.dirname(absolutePath));
    if (!isInsideRoot(input.canonicalRepoRoot, realParent)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-env-file-unsafe',
        `envFile "${input.relativeEnvFile}" parent resolves outside repository root (${realParent})`,
      );
    }
    if (input.identity.uid !== 0) {
      let current = realParent;
      while (isInsideRoot(input.canonicalRepoRoot, current)) {
        const dirStat = await stat(current);
        if (!canPosixIdentityExecute(dirStat, input.identity)) {
          throw new DevStandRunnerRefusal(
            'dev-stand-env-file-unsafe',
            `directory "${current}" containing envFile "${input.relativeEnvFile}" is not traversable by target uid=${input.identity.uid} gid=${input.identity.gid}`,
          );
        }
        if (current === input.canonicalRepoRoot) break;
        current = path.dirname(current);
      }
    }
    if (!canPosixIdentityRead(fileStat, input.identity)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-env-file-unsafe',
        `envFile "${input.relativeEnvFile}" (uid=${fileStat.uid} gid=${fileStat.gid} mode=${(fileStat.mode & 0o777).toString(8).padStart(4, '0')}) is not readable by target uid=${input.identity.uid} gid=${input.identity.gid}`,
      );
    }
    return { status: 'verified', absolutePath };
  } finally {
    await handle.close();
  }
}

/**
 * Resolve a role's declared executable (`bun`, bare runtime name, `./...`, or absolute path)
 * into an absolute path without checking host permissions (safe for cross-platform `explain`).
 */
export function resolveDevStandExecutablePath(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
}): string {
  const { declared, canonicalRepoRoot, bunPath, which } = input;
  if (isForbiddenShellExecutable(declared)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `shell launcher "${declared}" is not permitted`,
    );
  }
  let resolved: string;
  if (declared === 'bun' && bunPath !== undefined) {
    if (!path.isAbsolute(bunPath)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `--bun-path must be an absolute path: ${bunPath}`,
      );
    }
    resolved = bunPath;
  } else if (!declared.includes('/')) {
    const found = which(declared);
    const currentBase = path.basename(process.execPath).toLowerCase();
    if (found !== null) {
      resolved = found;
    } else if (
      declared === 'bun' &&
      (currentBase === 'bun' || currentBase === 'bun.exe')
    ) {
      resolved = process.execPath;
    } else {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `executable "${declared}" could not be resolved on PATH`,
      );
    }
  } else if (declared.startsWith('./')) {
    resolved = path.resolve(canonicalRepoRoot, declared);
  } else {
    resolved = declared;
  }

  if (isForbiddenShellExecutable(resolved)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `resolved executable "${resolved}" is a forbidden shell launcher`,
    );
  }
  return resolved;
}

async function verifyAncestorsTraversable(
  absoluteFilePath: string,
  identity: PosixAccessIdentity,
): Promise<void> {
  if (identity.uid === 0) return;
  if (absoluteFilePath === '/root' || absoluteFilePath.startsWith('/root/')) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${absoluteFilePath}" is inside /root and cannot be traversed by non-root uid=${identity.uid}; install the runtime in a shared location (e.g. /usr/local/bin) or pass --bun-path`,
    );
  }
  const ancestors: string[] = [];
  for (
    let dir = path.dirname(absoluteFilePath);
    dir !== path.dirname(dir);
    dir = path.dirname(dir)
  ) {
    ancestors.push(dir);
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    let dirStat: Stats;
    try {
      dirStat = await stat(dir);
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `directory "${dir}" on executable path "${absoluteFilePath}" does not exist or cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!canPosixIdentityExecute(dirStat, identity)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `directory "${dir}" on executable path "${absoluteFilePath}" is not traversable by uid=${identity.uid} gid=${identity.gid}`,
      );
    }
  }
}

/**
 * Resolve and verify a role's executable on disk before `apply`: rejects missing files,
 * non-executable files, symlinks to forbidden shells, repo-relative escapes, and paths
 * under directories untraversable by the target non-root user (such as `/root/...`).
 */
export async function verifyDevStandExecutable(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
  identity: PosixAccessIdentity;
}): Promise<string> {
  const resolved = resolveDevStandExecutablePath(input);
  await verifyAncestorsTraversable(resolved, input.identity);
  let realExecutable: string;
  try {
    realExecutable = await realpath(resolved);
  } catch (error) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${resolved}" does not exist or cannot be resolved`,
      { cause: error },
    );
  }
  if (isForbiddenShellExecutable(realExecutable)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${resolved}" resolves to forbidden shell launcher "${realExecutable}"`,
    );
  }
  if (
    input.declared.startsWith('./') &&
    !isInsideRoot(input.canonicalRepoRoot, realExecutable)
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `repo-relative executable "${input.declared}" resolves outside repository root (${realExecutable})`,
    );
  }
  await verifyAncestorsTraversable(realExecutable, input.identity);
  const execStat = await stat(realExecutable);
  if (!execStat.isFile()) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${realExecutable}" must be a regular file`,
    );
  }
  if (!canPosixIdentityExecute(execStat, input.identity)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${realExecutable}" is not executable by target uid=${input.identity.uid} gid=${input.identity.gid}`,
    );
  }
  return resolved;
}

/**
 * Scan `systemdUnitDir` for `.service` files owned by this stand and checkout whose role is no
 * longer declared in `declaration.roles`. Symlinks and foreign units are skipped safely.
 */
export async function findStaleDevStandUnits(input: {
  systemdUnitDir: string;
  declarationId: string;
  canonicalRepoRoot: string;
  declaredUnits: ReadonlySet<string>;
  declaredRoleIds: ReadonlySet<string>;
}): Promise<StaleDevStandUnit[]> {
  const entries = await readdirOrEmpty(input.systemdUnitDir);
  const stale: StaleDevStandUnit[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith('.service') || input.declaredUnits.has(name)) continue;
    const candidatePath = path.join(input.systemdUnitDir, name);
    const read = await readBoundedRegularFileNoFollow(candidatePath);
    if (read.status !== 'present') continue;
    const ownership = parseDevStandOwnership(read.bytes);
    if (ownership === null) continue;
    if (
      ownership.id === input.declarationId &&
      ownership.root === input.canonicalRepoRoot &&
      !input.declaredRoleIds.has(ownership.role)
    ) {
      stale.push({ unit: name, roleId: ownership.role, path: candidatePath });
    }
  }
  return stale;
}
