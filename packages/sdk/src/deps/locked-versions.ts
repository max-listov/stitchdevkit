import path from 'node:path';
import { z } from 'zod';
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
  /** The second copies of what the project itself depends on (`SecondCopy`). */
  readonly secondCopies: () => SecondCopy[];
}

/**
 * A package the project depends on that is installed a second time, because another package the
 * project depends on asks for a version its own does not satisfy. Only the release of `under`
 * decides this, so an upgrade of the project alone cannot end with one copy.
 */
export interface SecondCopy {
  readonly packageName: string;
  /** The version the project has. */
  readonly version: string;
  /** The direct dependency that brings the other copy, the version it brings and the range it asks for. */
  readonly under: string;
  readonly otherVersion: string;
  readonly asks: string | null;
}

const PackageDependenciesSchema = z.looseObject({
  dependencies: z.record(z.string(), z.string()).optional(),
});

function secondCopiesOf(lock: BunLock): SecondCopy[] {
  const direct = new Set(
    Object.values(lock.workspaces).flatMap((workspace) => [
      ...Object.keys(workspace.dependencies ?? {}),
      ...Object.keys(workspace.devDependencies ?? {}),
      ...Object.keys(workspace.optionalDependencies ?? {}),
    ]),
  );
  const copies: SecondCopy[] = [];
  for (const under of [...direct].sort()) {
    /* A workspace member is the project itself, and its versions are its own declaration. */
    if (resolvedVersion(lock, under) === null) continue;
    const information = PackageDependenciesSchema.safeParse(lock.packages[under]?.[2]);
    for (const packageName of [...direct].sort()) {
      const version = resolvedVersion(lock, packageName);
      const otherVersion = resolvedVersion(lock, `${under}/${packageName}`);
      if (version === null || otherVersion === null || version === otherVersion) continue;
      const asks = information.success
        ? information.data.dependencies?.[packageName]
        : undefined;
      copies.push({ packageName, version, under, otherVersion, asks: asks ?? null });
    }
  }
  return copies;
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
  if (text === null) return { versionOf: () => null, secondCopies: () => [] };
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
    secondCopies: () => secondCopiesOf(lock),
  };
}
