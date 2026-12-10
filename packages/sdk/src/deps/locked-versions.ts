import path from 'node:path';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import {
  BUN_LOCKFILE_MAX_BYTES,
  type BunLock,
  parseBunLockText,
} from '../bun-lockfile.ts';
import { SemanticVersionSchema } from '../semantic-version.ts';

/**
 * The versions an install root has, as its `bun.lock` resolves them. The version a dependency is
 * at is the locked one, not the floor of its range: `^1.0.0` locked at `1.4.0` is at `1.4.0`.
 */
export interface LockedVersions {
  /** The version `dependencyName` of the workspace member `memberName` (`null`: the root) resolves to. */
  readonly versionOf: (
    memberName: string | null,
    dependencyName: string,
  ) => string | null;
}

function resolvedVersion(lock: BunLock, key: string): string | null {
  const entry = lock.packages[key];
  const resolution = entry?.[0];
  if (typeof resolution !== 'string') return null;
  const at = resolution.lastIndexOf('@');
  if (at <= 0) return null;
  const version = resolution.slice(at + 1);
  return SemanticVersionSchema.safeParse(version).success ? version : null;
}

/**
 * Read `<installRoot>/bun.lock`. No lockfile means no locked versions; a lockfile that cannot be
 * read is refused, because a plan made without it could move a dependency below what is
 * installed.
 */
export async function readLockedVersions(installRoot: string): Promise<LockedVersions> {
  const file = path.join(installRoot, 'bun.lock');
  let text: string | null;
  try {
    text = await readBoundedRegularFileOrNull(file, BUN_LOCKFILE_MAX_BYTES);
  } catch (cause) {
    throw new Error(`deps-lockfile-unreadable: ${file} cannot be read`, { cause });
  }
  if (text === null) return { versionOf: () => null };
  const parsed = parseBunLockText(text);
  if (!parsed.ok)
    throw new Error(
      `deps-lockfile-unreadable: ${file} is not a Bun text lockfile (${parsed.reason})`,
    );
  const lock = parsed.lock;
  return {
    versionOf: (memberName, dependencyName) =>
      (memberName === null
        ? null
        : resolvedVersion(lock, `${memberName}/${dependencyName}`)) ??
      resolvedVersion(lock, dependencyName),
  };
}
