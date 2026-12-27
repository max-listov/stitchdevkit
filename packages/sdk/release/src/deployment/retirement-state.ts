import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { identityKey } from '../node/observation/release-identity.ts';
import { readState } from '../node/observation/release-state.ts';
import { readProductReleaseRegistryState } from '../product/product-release-registry.ts';
import { compareProductVersions } from '../product/product-version.ts';
import {
  type DeploymentRetirement,
  type DeploymentRetirementStep,
  DeploymentRetirementStepSchema,
  isCompletedDeploymentRetirement,
  readDeploymentRetirement,
} from './retirement.ts';
import { formatDeploymentIdentity } from './root-safety.ts';
import {
  PRODUCT_REGISTRY_RELATIVE_SEGMENTS,
  readDeploymentRootRegistry,
} from './roots.ts';

/** Thrown by `readBoundedRegularTextNoFollow` when a regular file exceeds `maxBytes`. */
export class BoundedFileSizeExceededError extends Error {
  constructor(
    readonly filePath: string,
    readonly maxBytes: number,
  ) {
    super(`File ${filePath} exceeds ${maxBytes} byte limit`);
    this.name = 'BoundedFileSizeExceededError';
  }
}

export const DeploymentRetirementSummarySchema = z.strictObject({
  revision: z.number().int().nonnegative(),
  startedAt: UtcInstantSchema,
  completedAt: UtcInstantSchema,
  reason: z.string().min(1),
  dataRemoved: z.boolean(),
  receiptDigest: Sha256HexSchema,
});

export const DeploymentRetirementStateSchema = z.discriminatedUnion('status', [
  z.strictObject({
    schema: z.literal('deployment-retirement-state/v1'),
    status: z.literal('active'),
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: AbsolutePathSchema,
    releaseSha: GitShaSchema.nullable(),
  }),
  z.strictObject({
    schema: z.literal('deployment-retirement-state/v1'),
    status: z.literal('retired'),
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: AbsolutePathSchema.nullable(),
    retiredRuntimeRoot: AbsolutePathSchema.nullable(),
    retiredReleaseSha: GitShaSchema.nullable(),
    retirement: DeploymentRetirementSummarySchema,
  }),
  z.strictObject({
    schema: z.literal('deployment-retirement-state/v1'),
    status: z.literal('incomplete'),
    identity: ReleaseObservationIdentitySchema,
    stoppedAt: DeploymentRetirementStepSchema.nullable(),
    completed: z.array(DeploymentRetirementStepSchema),
  }),
  z.strictObject({
    schema: z.literal('deployment-retirement-state/v1'),
    status: z.literal('absent'),
    identity: ReleaseObservationIdentitySchema,
    runtimeRoot: AbsolutePathSchema.nullable(),
  }),
  z.strictObject({
    schema: z.literal('deployment-retirement-state/v1'),
    status: z.literal('corrupt'),
    identity: ReleaseObservationIdentitySchema,
    detail: z.string().min(1),
  }),
]);
export type DeploymentRetirementState = z.infer<typeof DeploymentRetirementStateSchema>;

/** Read a regular non-symlink UTF-8 file strictly bounded to `maxBytes`; returns `null` only on `ENOENT`. */
export async function readBoundedRegularTextNoFollow(
  filePath: string,
  maxBytes: number,
  options?: { readonly requireOwnerOnly?: boolean; readonly expectedUid?: number },
): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    const flags =
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    handle = await open(filePath, flags);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Expected a regular file: ${filePath}`);
    }
    if (options?.requireOwnerOnly && (info.mode & 0o077) !== 0) {
      throw new Error(
        `File ${filePath} must not grant group or world permissions (mode 0${(info.mode & 0o777).toString(8).padStart(3, '0')})`,
      );
    }
    if (options?.expectedUid !== undefined && info.uid !== options.expectedUid) {
      throw new Error(
        `File ${filePath} is owned by uid ${info.uid}, expected ${options.expectedUid}`,
      );
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const buffer = new Uint8Array(Math.min(maxBytes + 1, 64 * 1024));
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new BoundedFileSizeExceededError(filePath, maxBytes);
      }
      chunks.push(buffer.slice(0, bytesRead));
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } finally {
    await handle.close();
  }
}

/** Verify every path segment under `root` is a non-symlink directory (or leaf) before reading. */
export async function assertNoSymlinkSegments(
  root: string,
  relativeSegments: readonly string[],
): Promise<'present' | 'missing'> {
  let cursor = path.resolve(root);
  for (let index = 0; index < relativeSegments.length; index += 1) {
    const segment = relativeSegments[index];
    if (!segment) continue;
    cursor = path.join(cursor, segment);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(cursor);
    } catch (error) {
      if (isMissing(error)) return 'missing';
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Symbolic link refused along path: ${cursor}`);
    }
    const isLast = index === relativeSegments.length - 1;
    if (!isLast && !info.isDirectory()) {
      throw new Error(`Expected directory along path: ${cursor}`);
    }
  }
  return 'present';
}

async function readFallbackShaFromProductRegistry(
  runtimeRoot: string,
): Promise<string | null> {
  const presence = await assertNoSymlinkSegments(
    runtimeRoot,
    PRODUCT_REGISTRY_RELATIVE_SEGMENTS,
  );
  if (presence === 'missing') return null;
  const registryFile = path.join(runtimeRoot, ...PRODUCT_REGISTRY_RELATIVE_SEGMENTS);
  const raw = await readBoundedRegularTextNoFollow(registryFile, 4 * 1024 * 1024);
  if (raw === null) return null;
  const parsed = await readProductReleaseRegistryState(registryFile);
  if (parsed.status !== 'ok') {
    throw new Error(
      `deployment-retirement-registry-corrupt: ${registryFile} (${parsed.reason})`,
    );
  }
  const verified = parsed.publications.filter(
    (publication) =>
      !parsed.unverifiedTargets.some(
        (entry) =>
          entry.unitId === publication.release.unit.id &&
          entry.version === publication.release.version,
      ),
  );
  if (verified.length === 0) return null;
  const latestByUnit = new Map<string, (typeof verified)[number]>();
  for (const publication of verified) {
    const unitId = publication.release.unit.id;
    const current = latestByUnit.get(unitId);
    if (
      current === undefined ||
      compareProductVersions(
        publication.release.version,
        current.release.version,
        publication.release.unit.versionStrategy,
      ) > 0
    ) {
      latestByUnit.set(unitId, publication);
    }
  }
  const uniqueShas = [
    ...new Set(
      [...latestByUnit.values()].map((publication) => publication.release.identity.sha),
    ),
  ];
  return uniqueShas.length === 1 ? (uniqueShas[0] ?? null) : null;
}

async function readFallbackShaFromCurrentSymlink(
  runtimeRoot: string,
): Promise<string | null> {
  const currentLink = path.join(runtimeRoot, 'current');
  let linkStat: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStat = await lstat(currentLink);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!linkStat.isSymbolicLink()) return null;
  const [canonicalRoot, resolvedTarget] = await Promise.all([
    realpath(runtimeRoot),
    realpath(currentLink),
  ]);
  const expectedReleasesDir = path.join(canonicalRoot, 'releases');
  if (path.dirname(resolvedTarget) !== expectedReleasesDir) return null;
  const sha = GitShaSchema.safeParse(path.basename(resolvedTarget));
  return sha.success ? sha.data : null;
}

async function currentSymlinkExists(runtimeRoot: string): Promise<boolean> {
  try {
    await lstat(path.join(runtimeRoot, 'current'));
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function sameTombstone(
  before: DeploymentRetirement | null,
  after: DeploymentRetirement | null,
): boolean {
  if (before === null && after === null) return true;
  if (before === null || after === null) return false;
  return (
    before.revision === after.revision &&
    canonicalDigest(before) === canonicalDigest(after)
  );
}

/**
 * Inspect whether a deployment identity on this node is active, cleanly retired,
 * partially retired (`incomplete`), or absent.
 *
 * Reads the retirement tombstone before AND after inspecting `catalog.json`,
 * `observation/index.json`, `deployment-roots.json`, and `<runtimeRoot>/current`
 * so concurrent retirement or activation transitions fail closed instead of pairing
 * stale state.
 */
export async function readDeploymentRetirementState(input: {
  stateRoot: string;
  catalogFile: string;
  observationStateRoot?: string | undefined;
  identity: ReleaseObservationIdentity;
}): Promise<DeploymentRetirementState> {
  const identity = ReleaseObservationIdentitySchema.parse(input.identity);
  const stateRoot = path.resolve(input.stateRoot);
  const catalogFile = path.resolve(input.catalogFile);
  const observationStateRoot = input.observationStateRoot
    ? path.resolve(input.observationStateRoot)
    : undefined;
  const key = canonicalJson(identity);
  const obsKey = identityKey(identity);

  const tombstoneBefore = await readDeploymentRetirement(stateRoot, identity);
  const [registry, catalog, observation] = await Promise.all([
    readDeploymentRootRegistry(stateRoot),
    readHostAppsCatalog(catalogFile),
    observationStateRoot ? readState(observationStateRoot) : Promise.resolve(null),
  ]);
  if (observation && observation.unknownKeys.length > 0) {
    throw new Error(
      `deployment-retirement-observation-newer-than-reader: observation index carries unknown keys (${observation.unknownKeys.join(', ')})`,
    );
  }
  const ownedRoot =
    registry.deployments.find((entry) => canonicalJson(entry.identity) === key)
      ?.runtimeRoot ?? null;
  const currentExists =
    ownedRoot !== null ? await currentSymlinkExists(ownedRoot) : false;
  const tombstoneAfter = await readDeploymentRetirement(stateRoot, identity);
  if (!sameTombstone(tombstoneBefore, tombstoneAfter)) {
    throw new Error(
      `deployment-retirement-state-concurrent-change: retirement record for ${formatDeploymentIdentity(identity)} changed during read`,
    );
  }

  const activeCatalogRow = catalog.deployments.find(
    (entry) => canonicalJson(entry.identity) === key,
  );
  if (activeCatalogRow) {
    return DeploymentRetirementStateSchema.parse({
      schema: 'deployment-retirement-state/v1',
      status: 'active',
      identity,
      runtimeRoot: activeCatalogRow.runtimeRoot,
      releaseSha: activeCatalogRow.releaseSha ?? null,
    });
  }

  const checkpoint = observation?.state.checkpoints[obsKey];
  if (checkpoint && (checkpoint.active || checkpoint.accepted)) {
    const isPreActivationOnly =
      ownedRoot !== null &&
      path.resolve(checkpoint.runtimeRoot) === path.resolve(ownedRoot) &&
      !currentExists;
    if (!isPreActivationOnly) {
      return DeploymentRetirementStateSchema.parse({
        schema: 'deployment-retirement-state/v1',
        status: 'active',
        identity,
        runtimeRoot: checkpoint.runtimeRoot,
        releaseSha: null,
      });
    }
  }

  if (tombstoneBefore === null) {
    return DeploymentRetirementStateSchema.parse({
      schema: 'deployment-retirement-state/v1',
      status: 'absent',
      identity,
      runtimeRoot: ownedRoot,
    });
  }

  if (!isCompletedDeploymentRetirement(tombstoneBefore, identity)) {
    const completed: DeploymentRetirementStep[] = [...tombstoneBefore.completed];
    return DeploymentRetirementStateSchema.parse({
      schema: 'deployment-retirement-state/v1',
      status: 'incomplete',
      identity,
      stoppedAt: tombstoneBefore.stoppedAt,
      completed,
    });
  }

  const relocatedOrWiped =
    tombstoneBefore.dataRemoved ||
    (tombstoneBefore.retiredRuntimeRoot !== undefined &&
      ownedRoot !== null &&
      path.resolve(ownedRoot) !== path.resolve(tombstoneBefore.retiredRuntimeRoot));
  if (ownedRoot !== null && currentExists && relocatedOrWiped) {
    return DeploymentRetirementStateSchema.parse({
      schema: 'deployment-retirement-state/v1',
      status: 'active',
      identity,
      runtimeRoot: ownedRoot,
      releaseSha: null,
    });
  }

  let retiredReleaseSha: string | null = tombstoneBefore.retiredReleaseSha ?? null;
  if (retiredReleaseSha === null && ownedRoot !== null) {
    retiredReleaseSha = await readFallbackShaFromProductRegistry(ownedRoot);
    if (retiredReleaseSha === null && currentExists) {
      retiredReleaseSha = await readFallbackShaFromCurrentSymlink(ownedRoot);
    }
  }

  return DeploymentRetirementStateSchema.parse({
    schema: 'deployment-retirement-state/v1',
    status: 'retired',
    identity,
    runtimeRoot: ownedRoot,
    retiredRuntimeRoot: tombstoneBefore.retiredRuntimeRoot ?? null,
    retiredReleaseSha,
    retirement: {
      revision: tombstoneBefore.revision,
      startedAt: tombstoneBefore.startedAt,
      completedAt: tombstoneBefore.completedAt,
      reason: tombstoneBefore.reason,
      dataRemoved: tombstoneBefore.dataRemoved,
      receiptDigest: canonicalDigest(tombstoneBefore),
    },
  });
}

export function describeDeploymentRetirementState(
  state: DeploymentRetirementState,
): string {
  const who = formatDeploymentIdentity(state.identity);
  if (state.status === 'active') {
    return `${who} · active at ${state.runtimeRoot}${state.releaseSha ? ` (${state.releaseSha.slice(0, 12)})` : ''}`;
  }
  if (state.status === 'retired') {
    return `${who} · retired · root ${state.runtimeRoot ?? 'none'} · release ${state.retiredReleaseSha ? state.retiredReleaseSha.slice(0, 12) : 'unknown'} · rev ${state.retirement.revision}`;
  }
  if (state.status === 'incomplete') {
    return `${who} · incomplete retirement (stopped at ${state.stoppedAt ?? 'unknown'})`;
  }
  if (state.status === 'corrupt') {
    return `${who} · corrupt (${state.detail})`;
  }
  return `${who} · absent (root ${state.runtimeRoot ?? 'none'})`;
}
