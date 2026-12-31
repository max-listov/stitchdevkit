import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathWithoutProcessNames, programNameOf } from '../../../src/process-names.ts';
import { DevStandRunnerRefusal } from './contract.ts';
import {
  canPosixIdentityExecute,
  isInsideRoot,
  type PosixAccessIdentity,
} from './ownership.ts';
import { isForbiddenShellExecutable } from './shell-executable.ts';

const SHARED_SYSTEM_BIN_DIRS: ReadonlySet<string> = new Set([
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
]);

const BUN_BINARY_NAME_PATTERN = /^bun(?:\.exe|-[0-9A-Za-z._-]+)?$/i;

/** Whether `filePath`, or the file a link at it resolves to, is named like a bun runtime. */
function namesBun(filePath: string): boolean {
  if (BUN_BINARY_NAME_PATTERN.test(programNameOf(filePath))) return true;
  const target = inspectCandidateTargetSync(filePath);
  return target !== null && BUN_BINARY_NAME_PATTERN.test(programNameOf(target));
}

function isExecutableRegularFileSync(candidate: string): boolean {
  try {
    const fileStat = statSync(candidate);
    return fileStat.isFile() && (fileStat.mode & 0o111) !== 0;
  } catch {
    // tolerates: absent, unreadable, or broken path segment during PATH/preferred-dir scan.
    return false;
  }
}

/**
 * Scan absolute directories from a POSIX `PATH` string for all executable matches of bare `name`,
 * ignoring empty or relative segments (such as `""` or `"."`) to prevent CWD hijacking.
 */
export function scanPathForExecutables(
  name: string,
  pathEnv: string | undefined,
): string[] {
  if (!name || name.includes('/') || name === '.' || name === '..' || !pathEnv) {
    return [];
  }
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const rawDir of pathEnv.split(path.delimiter)) {
    if (!rawDir || !path.isAbsolute(rawDir)) continue;
    const normalizedDir = path.posix.normalize(rawDir);
    const dir =
      normalizedDir.length > 1 && normalizedDir.endsWith('/')
        ? normalizedDir.slice(0, -1)
        : normalizedDir;
    const candidate = path.posix.join(dir, name);
    if (seen.has(candidate)) continue;
    if (isExecutableRegularFileSync(candidate)) {
      seen.add(candidate);
      matches.push(candidate);
    }
  }
  return matches;
}

function inspectCandidateTargetSync(candidate: string): string | null {
  try {
    return realpathSync(candidate);
  } catch {
    // tolerates: unprivileged caller may hit EACCES when resolving symlink into /root; inspect raw link target next.
  }
  try {
    const entry = lstatSync(candidate);
    if (!entry.isSymbolicLink()) return null;
    const linkTarget = readlinkSync(candidate);
    return path.isAbsolute(linkTarget)
      ? path.posix.normalize(linkTarget)
      : path.posix.resolve(path.posix.dirname(candidate), linkTarget);
  } catch {
    // tolerates: non-existent or mocked candidate path cannot be inspected synchronously.
    return null;
  }
}

function candidateTier(
  candidate: string,
  preferredDirs: ReadonlySet<string>,
): { tier: number; target: string | null } {
  const target = inspectCandidateTargetSync(candidate);
  if (
    isInsideRoot('/root', candidate) ||
    (target !== null && isInsideRoot('/root', target))
  ) {
    return { tier: 3, target };
  }
  const dir = path.posix.dirname(candidate);
  if (preferredDirs.has(dir)) return { tier: 0, target };
  if (SHARED_SYSTEM_BIN_DIRS.has(dir)) return { tier: 1, target };
  return { tier: 2, target };
}

function collectBareExecutableCandidates(input: {
  declared: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
}): string[] {
  const { declared, which, whichAll, preferredBinDirs } = input;
  const raw: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string) => {
    if (!candidate || !path.isAbsolute(candidate) || seen.has(candidate)) return;
    seen.add(candidate);
    raw.push(candidate);
  };
  for (const dir of preferredBinDirs ?? []) {
    const candidate = path.posix.join(dir, declared);
    if (isExecutableRegularFileSync(candidate)) push(candidate);
  }
  if (whichAll !== undefined) {
    for (const found of whichAll(declared)) push(found);
  } else {
    const found = which(declared);
    if (found !== null) push(found);
  }
  if (raw.length === 0) {
    const currentBase = programNameOf(process.execPath).toLowerCase();
    if (declared === 'bun' && (currentBase === 'bun' || currentBase === 'bun.exe')) {
      push(process.execPath);
    }
  }
  if (raw.length === 0) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${declared}" could not be resolved on PATH`,
    );
  }
  const preferredSet = new Set(preferredBinDirs ?? []);
  return raw
    .map((candidate, index) => ({
      candidate,
      index,
      ...candidateTier(candidate, preferredSet),
    }))
    .sort((left, right) => left.tier - right.tier || left.index - right.index)
    .map((entry) => entry.candidate);
}

/**
 * How the host finds an executable by its bare name: every match on `PATH`, then what `which`
 * answers, or only what an injected `which` answers. The driver that renders a role and the
 * loader that evaluates `devkit.dev.ts` both look up through this, so they see the same files.
 * The named runtimes of the job this process runs in are left out: they end with that job, and what
 * is found here is written into the definition of another.
 */
export function hostExecutableLookup(input: {
  which?: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  pathEnv?: string;
}): {
  which: (name: string) => string | null;
  whichAll: (name: string) => readonly string[];
} {
  const searched = pathWithoutProcessNames(input.pathEnv ?? Bun.env.PATH ?? '');
  const which = input.which ?? ((name: string) => Bun.which(name, { PATH: searched }));
  if (input.whichAll !== undefined) return { which, whichAll: input.whichAll };
  if (input.which !== undefined)
    return {
      which,
      whichAll: (name) => {
        const found = which(name);
        return found !== null ? [found] : [];
      },
    };
  return {
    which,
    whichAll: (name) => {
      const scanned = scanPathForExecutables(name, searched);
      if (scanned.length > 0) return scanned;
      const found = which(name);
      return found !== null ? [found] : [];
    },
  };
}

/**
 * Where bun is looked for, most preferred first: the one list the `devkit.dev.ts` loader and a
 * role whose executable is `bun` both choose from, so the declaration and its unit run the same
 * runtime. A named bun (`--bun-path`, or `bunPath` of the host defaults) is the only candidate,
 * and one that is not an absolute path to a bun is refused rather than skipped or run as it is.
 */
export function rankedBunCandidates(input: {
  bunPath?: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
}): string[] {
  const { bunPath } = input;
  if (bunPath !== undefined) {
    if (!path.isAbsolute(bunPath))
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `--bun-path must be an absolute path: ${bunPath}`,
      );
    if (!namesBun(bunPath))
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `--bun-path ${bunPath} does not name a bun executable; pass the path of bun itself`,
      );
    return [bunPath];
  }
  return collectBareExecutableCandidates({ ...input, declared: 'bun' });
}

function resolveExecutableCandidatesSync(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
}): string[] {
  const { declared, canonicalRepoRoot, bunPath } = input;
  if (isForbiddenShellExecutable(declared)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `shell launcher "${declared}" is not permitted`,
    );
  }
  let candidates: string[];
  if (declared === 'bun') {
    candidates = rankedBunCandidates({
      ...input,
      ...(bunPath !== undefined ? { bunPath } : {}),
    });
  } else if (!declared.includes('/')) {
    candidates = collectBareExecutableCandidates(input);
  } else if (declared.startsWith('./')) {
    candidates = [path.resolve(canonicalRepoRoot, declared)];
  } else {
    candidates = [declared];
  }
  for (const candidate of candidates) {
    if (isForbiddenShellExecutable(candidate)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `resolved executable "${candidate}" is a forbidden shell launcher`,
      );
    }
  }
  return candidates;
}

/**
 * Resolve a role's declared executable (`bun`, bare runtime name, `./...`, or absolute path)
 * into an absolute path without checking host DAC permissions (safe for cross-platform `explain`).
 */
export function resolveDevStandExecutablePath(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
}): string {
  const candidates = resolveExecutableCandidatesSync(input);
  for (const candidate of candidates) {
    const target = inspectCandidateTargetSync(candidate);
    if (target !== null && isForbiddenShellExecutable(target)) continue;
    return candidate;
  }
  throw new DevStandRunnerRefusal(
    'dev-stand-executable-unsafe',
    `every resolved candidate for "${input.declared}" points to a forbidden shell launcher`,
  );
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
    let dirStat: Awaited<ReturnType<typeof stat>>;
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

const MAX_SYMLINK_HOPS = 40;

async function resolveAndVerifyExecutableHops(
  startPath: string,
  identity: PosixAccessIdentity,
): Promise<string> {
  let current = startPath;
  for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
    await verifyAncestorsTraversable(current, identity);
    let realParent: string;
    try {
      realParent = await realpath(path.dirname(current));
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `parent directory of "${current}" does not exist or cannot be resolved`,
        { cause: error },
      );
    }
    const canonicalHopPath = path.join(realParent, path.basename(current));
    if (canonicalHopPath !== current) {
      await verifyAncestorsTraversable(canonicalHopPath, identity);
    }
    let entry: Awaited<ReturnType<typeof lstat>>;
    try {
      entry = await lstat(current);
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `executable "${current}" does not exist or cannot be inspected`,
        { cause: error },
      );
    }
    if (!entry.isSymbolicLink()) {
      break;
    }
    if (hop === MAX_SYMLINK_HOPS) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `executable "${startPath}" exceeded ${MAX_SYMLINK_HOPS} symlink hops`,
      );
    }
    let linkTarget: string;
    try {
      linkTarget = await readlink(current);
    } catch (error) {
      throw new DevStandRunnerRefusal(
        'dev-stand-executable-unsafe',
        `executable symlink "${current}" cannot be read`,
        { cause: error },
      );
    }
    current = path.isAbsolute(linkTarget)
      ? path.posix.normalize(linkTarget)
      : path.posix.resolve(path.posix.dirname(current), linkTarget);
  }
  let realExecutable: string;
  try {
    realExecutable = await realpath(current);
  } catch (error) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${startPath}" does not exist or cannot be resolved`,
      { cause: error },
    );
  }
  await verifyAncestorsTraversable(realExecutable, identity);
  return realExecutable;
}

async function verifySingleExecutableCandidate(input: {
  declared: string;
  canonicalRepoRoot: string;
  resolved: string;
  identity: PosixAccessIdentity;
}): Promise<string> {
  const { resolved, identity } = input;
  const realExecutable = await resolveAndVerifyExecutableHops(resolved, identity);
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
  const execStat = await stat(realExecutable);
  if (!execStat.isFile()) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${realExecutable}" must be a regular file`,
    );
  }
  if (!canPosixIdentityExecute(execStat, identity)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `executable "${realExecutable}" is not executable by target uid=${identity.uid} gid=${identity.gid}`,
    );
  }
  return resolved;
}

/**
 * Shared async candidate resolver used by `status`, Linux `explain`, `apply`, and `up` so every
 * command chooses the exact same accessible runtime executable and never causes false drift.
 */
export async function resolveAccessibleDevStandExecutable(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
  identity: PosixAccessIdentity;
  strict: boolean;
}): Promise<string> {
  const candidates = resolveExecutableCandidatesSync(input);
  let firstFailure: unknown;
  for (const candidate of candidates) {
    try {
      return await verifySingleExecutableCandidate({
        declared: input.declared,
        canonicalRepoRoot: input.canonicalRepoRoot,
        resolved: candidate,
        identity: input.identity,
      });
    } catch (error) {
      // tolerates: an inaccessible or untraversable PATH candidate yields to the next ranked candidate; first failure is rethrown in strict mode.
      if (firstFailure === undefined) firstFailure = error;
    }
  }
  if (input.strict) {
    throw firstFailure;
  }
  return resolveDevStandExecutablePath(input);
}

/**
 * Resolve and verify a role's executable on disk before `apply`/`up`: rejects missing files,
 * non-executable files, symlinks to forbidden shells, repo-relative escapes, and paths
 * under directories untraversable by the target non-root user (such as `/root/...`).
 */
export async function verifyDevStandExecutable(input: {
  declared: string;
  canonicalRepoRoot: string;
  bunPath?: string;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  preferredBinDirs?: readonly string[];
  identity: PosixAccessIdentity;
}): Promise<string> {
  return await resolveAccessibleDevStandExecutable({ ...input, strict: true });
}
