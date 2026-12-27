import { readdir, readlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../../src/bounded-file.ts';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { compareSemanticVersions } from '../../../../src/semantic-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  type GenerationInUse,
  generationInUse,
} from '../../host-apps/generation-in-use.ts';
import { describeFailure } from '../../terminal/failure-text.ts';

export const NODE_DEV_BUILD_FILE = 'dev-build.json';
const DEV_BUILD_MAX_BYTES = 64 * 1024;

/** Matches either a signed release generation (`X.Y.Z`) or a dev-delivered slot (`X.Y.Z-dev.<hex>`). */
const NODE_GENERATION_NAME_PATTERN =
  /^([0-9]+\.[0-9]+\.[0-9]+)(?:-dev\.([0-9a-f]{8,64}))?$/;

const DEV_GENERATION_NAME_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+-dev\.[0-9a-f]{8,64}$/;

export function parseNodeGenerationName(
  name: string,
): { version: string; devHash: string | null } | null {
  const match = NODE_GENERATION_NAME_PATTERN.exec(name);
  if (!match?.[1]) return null;
  return { version: match[1], devHash: match[2] ?? null };
}

export function isNodeGenerationName(name: string): boolean {
  return NODE_GENERATION_NAME_PATTERN.test(name);
}

function isDevGenerationName(name: string): boolean {
  return DEV_GENERATION_NAME_PATTERN.test(name);
}

export function formatDevGenerationName(version: string, buildHash: string): string {
  const parsedVersion = ReleaseVersionSchema.parse(version);
  const parsedHash = Sha256HexSchema.parse(buildHash);
  return `${parsedVersion}-dev.${parsedHash.slice(0, 12)}`;
}

export const NodeDevBuildRecordSchema = z.strictObject({
  schema: z.literal('node-dev-delivery/v1'),
  buildHash: Sha256HexSchema,
  generationName: z.string().regex(DEV_GENERATION_NAME_PATTERN),
  baseVersion: ReleaseVersionSchema,
  installedAt: UtcInstantSchema,
  previousReleaseVersion: ReleaseVersionSchema.nullable(),
  previousBinarySha256: Sha256HexSchema.nullable(),
  holdCreatedByDevDelivery: z.boolean(),
  sourceLabel: z.string().min(1).max(256),
});
export type NodeDevBuildRecord = z.infer<typeof NodeDevBuildRecordSchema>;

export async function readNodeDevBuild(
  stateRoot: string,
): Promise<NodeDevBuildRecord | null> {
  const filePath = path.join(path.resolve(stateRoot), NODE_DEV_BUILD_FILE);
  const stat = await lstatOrNull(filePath);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`node-dev-build-unreadable: ${filePath} must be a regular file`);
  }
  const raw = await readBoundedRegularFile(filePath, DEV_BUILD_MAX_BYTES);
  const checked = NodeDevBuildRecordSchema.safeParse(parseJsonOrNull(raw));
  if (!checked.success) {
    throw new Error(
      `node-dev-build-invalid: ${filePath} is not a valid dev-build record`,
      { cause: checked.error },
    );
  }
  return checked.data;
}

/** Non-throwing read of active dev-build metadata for `devkit status`. */
export async function inspectNodeDevBuildStatus(stateRoot: string): Promise<{
  devBuild: NodeDevBuildRecord | null;
  devBuildFailure?: string;
}> {
  try {
    return { devBuild: await readNodeDevBuild(stateRoot) };
  } catch (error) {
    return { devBuild: null, devBuildFailure: describeFailure(error) };
  }
}

export async function writeNodeDevBuild(
  stateRoot: string,
  record: NodeDevBuildRecord,
): Promise<void> {
  const validated = NodeDevBuildRecordSchema.parse(record);
  const filePath = path.join(path.resolve(stateRoot), NODE_DEV_BUILD_FILE);
  await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o644,
  });
}

export async function removeNodeDevBuild(stateRoot: string): Promise<void> {
  await rm(path.join(path.resolve(stateRoot), NODE_DEV_BUILD_FILE), { force: true });
}

/** True when `libraryRoot/current` currently points at a `-dev.<hash>` generation slot. */
export async function isDevGenerationActive(libraryRoot: string): Promise<boolean> {
  const resolved = await readlink(path.join(libraryRoot, 'current')).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (resolved === null) return false;
  return isDevGenerationName(path.basename(resolved));
}

/**
 * Whether this node currently runs a working-tree dev build (`current -> *-dev.*` or a valid
 * `dev-build.json`). Returns `null` when `dev-build.json` exists but cannot be read or parsed.
 */
export async function readNodeDevBuildActive(paths: {
  libraryRoot: string;
  stateRoot: string;
}): Promise<boolean | null> {
  if (await isDevGenerationActive(paths.libraryRoot)) return true;
  const status = await inspectNodeDevBuildStatus(paths.stateRoot);
  if (status.devBuildFailure !== undefined) return null;
  return status.devBuild !== null;
}

type NodeUpdateVersionDecision =
  | { status: 'updated'; detail: string }
  | { status: 'current'; detail: string }
  | { status: 'origin-behind'; detail: string }
  | { status: 'unavailable'; detail: string };

/**
 * Decide whether an offered signed release replaces, matches, or falls behind the node's
 * current surface, accounting for an active working-tree dev build.
 *
 * - An unreadable or corrupt `dev-build.json` fails closed as `unavailable` naming
 *   `node-dev-build-invalid`, even when the active slot is a normal signed release.
 * - While a dev build is active, a signed release older than the dev build's version is
 *   accepted only when it is at or above the dev-build record's `previousReleaseVersion`;
 *   otherwise it is refused as `origin-behind`.
 * - When a dev slot is active without a record (or with `previousReleaseVersion: null`),
 *   no rollback floor is known, so only `availableVersion >= installedVersion` is accepted.
 */
export async function decideNodeUpdateWithDevBuild(input: {
  paths: { libraryRoot: string; stateRoot: string };
  installedVersion: string | null;
  availableVersion: string;
  /** Human label for the signed release, e.g. `v0.296.0 (owner/repo)` or `0.296.0`. */
  offeredLabel?: string;
  /** Human label for the authority, e.g. `signed GitHub Releases (owner/repo)` or `the authority`. */
  authorityLabel?: string;
}): Promise<NodeUpdateVersionDecision> {
  let devRecord: NodeDevBuildRecord | null;
  try {
    devRecord = await readNodeDevBuild(input.paths.stateRoot);
  } catch (error) {
    const reason = describeFailure(error);
    return {
      status: 'unavailable',
      detail: reason.startsWith('node-dev-build-invalid')
        ? reason
        : `node-dev-build-invalid: ${reason}`,
    };
  }

  const devSlotActive = await isDevGenerationActive(input.paths.libraryRoot);
  const devActive = devSlotActive || devRecord !== null;
  const floor = devRecord?.previousReleaseVersion ?? null;
  const offeredLabel = input.offeredLabel ?? input.availableVersion;
  const authorityLabel = input.authorityLabel ?? 'the authority';

  if (input.installedVersion === null) {
    if (floor !== null && compareSemanticVersions(input.availableVersion, floor) < 0) {
      return {
        status: 'origin-behind',
        detail: `${authorityLabel} offers ${input.availableVersion}, which is behind the recorded previous signed release ${floor}`,
      };
    }
    return {
      status: 'updated',
      detail:
        input.offeredLabel !== undefined
          ? `no surface is installed yet; ${offeredLabel} is available`
          : 'no surface is installed yet',
    };
  }

  const order = compareSemanticVersions(input.availableVersion, input.installedVersion);

  if (devActive) {
    if (floor !== null && compareSemanticVersions(input.availableVersion, floor) < 0) {
      return {
        status: 'origin-behind',
        detail: `${authorityLabel} offers ${input.availableVersion}, which is behind the recorded previous signed release ${floor} for tree dev build ${input.installedVersion}`,
      };
    }
    if (order < 0 && floor === null) {
      return {
        status: 'origin-behind',
        detail: `${authorityLabel} offers ${input.availableVersion}, which is behind tree dev build ${input.installedVersion} with no recorded previous signed release floor`,
      };
    }
    return {
      status: 'updated',
      detail: `tree dev build ${input.installedVersion} is replaced with signed release ${offeredLabel}`,
    };
  }

  if (order < 0) {
    return {
      status: 'origin-behind',
      detail: `${authorityLabel} offers ${input.availableVersion}, which is behind installed ${input.installedVersion}`,
    };
  }
  if (order === 0) {
    return {
      status: 'current',
      detail:
        input.offeredLabel !== undefined
          ? `installed ${input.installedVersion} matches signed release ${offeredLabel}`
          : `installed ${input.installedVersion} is what ${authorityLabel} offers`,
    };
  }
  return {
    status: 'updated',
    detail:
      input.offeredLabel !== undefined
        ? `${input.installedVersion} -> ${offeredLabel}`
        : `${input.installedVersion} -> ${input.availableVersion}`,
  };
}

/** The `*-dev.*` generation directories present under `libraryRoot`, sorted. */
export async function listDevGenerations(libraryRoot: string): Promise<string[]> {
  const entries = await readdir(libraryRoot, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    },
  );
  return entries
    .filter((entry) => entry.isDirectory() && isDevGenerationName(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Remove the `*-dev.*` generation directories except `keepGeneration` and those something still
 * runs from; a later delivery or update removes them once they are free.
 */
export async function cleanupDevGenerations(
  libraryRoot: string,
  keepGeneration?: string,
  inUse: GenerationInUse = generationInUse,
): Promise<string[]> {
  const removed: string[] = [];
  for (const name of await listDevGenerations(libraryRoot)) {
    if (keepGeneration !== undefined && name === keepGeneration) continue;
    const directory = path.join(libraryRoot, name);
    const used = await inUse(directory);
    if (used !== null) {
      console.error(`→ ${name} is kept: ${used}`);
      continue;
    }
    await rm(directory, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
