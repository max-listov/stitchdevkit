import path from 'node:path';
import { acquireRunScratch } from 'stitchdevkit';
import { NODE_MULTICALL_BINARY } from '../../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../../packages/sdk/release/src/host-apps/paths.ts';
import { readInstalledAppsVersion } from '../../packages/sdk/release/src/node/commands/export-inventory.ts';
import { nodeSurfaceApply } from '../../packages/sdk/release/src/node/update/apply.ts';
import {
  cleanupDevGenerations,
  isDevGenerationActive,
  listDevGenerations,
  type NodeDevBuildRecord,
  readNodeDevBuild,
  removeNodeDevBuild,
  writeNodeDevBuild,
} from '../../packages/sdk/release/src/node/update/dev-build.ts';
import {
  holdNodeSurface,
  readNodeSurfaceHold,
  releaseNodeSurfaceHold,
} from '../../packages/sdk/release/src/node/update/hold.ts';
import { runNodeUpdate } from '../../packages/sdk/release/src/node/update/update.ts';
import { fileSha256OrNull } from '../../packages/sdk/src/file-sha256.ts';
import { nodeTargetRoot } from '../../packages/sdk/src/node-target-root.ts';
import { assertOwnedDevDeliveryTarget, type PackedDevBuild } from './pack.ts';

/** Resolve platform node paths through the single canonical `hostAppsPlatformPaths` contract. */
export function resolveDevDeliveryPaths(input: {
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
}) {
  const where = {
    platform: input.platform ?? process.platform,
    targetRoot: nodeTargetRoot({ targetRoot: input.targetRoot }),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
  };
  return {
    where,
    paths: hostAppsPlatformPaths(where),
  };
}

/** Deliver a packed tree dev build to a local node surface (or isolated `targetRoot`). */
export async function deliverDevBuildLocally(input: {
  build: PackedDevBuild;
  confirm: boolean;
  allowProduction?: boolean;
  sourceLabel?: string;
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
  runtime?: string;
  apply?: ReturnType<typeof nodeSurfaceApply>;
}): Promise<{
  status: 'dry-run' | 'delivered';
  buildHash: string;
  generationName: string;
  version: string;
  previousReleaseVersion: string | null;
  holdCreatedByDevDelivery: boolean;
}> {
  const { where, paths } = resolveDevDeliveryPaths(input);
  await assertOwnedDevDeliveryTarget({
    targetRoot: where.targetRoot,
    stateRoot: paths.stateRoot,
    profileFile: paths.profileFile,
    allowProduction: input.allowProduction === true,
  });

  const existingDev = await readNodeDevBuild(paths.stateRoot);
  const currentVersion = await readInstalledAppsVersion(paths.libraryRoot);
  const devCurrentlyActive = await isDevGenerationActive(paths.libraryRoot);
  const previousReleaseVersion = devCurrentlyActive
    ? existingDev !== null
      ? existingDev.previousReleaseVersion
      : currentVersion
    : currentVersion;

  if (!input.confirm) {
    return {
      status: 'dry-run',
      buildHash: input.build.buildHash,
      generationName: input.build.generationName,
      version: input.build.version,
      previousReleaseVersion,
      holdCreatedByDevDelivery: false,
    };
  }

  const previousBinarySha256 =
    existingDev !== null
      ? existingDev.previousBinarySha256
      : previousReleaseVersion
        ? await fileSha256OrNull(
            path.join(paths.libraryRoot, previousReleaseVersion, NODE_MULTICALL_BINARY),
          )
        : null;

  /* Fail closed if an existing manual surface-hold.json is corrupt so restore cannot destroy it. */
  const existingHold = await readNodeSurfaceHold(paths.stateRoot);
  const holdCreatedByDevDelivery = existingDev
    ? existingDev.holdCreatedByDevDelivery
    : existingHold === null;

  const runtime = input.runtime ?? process.execPath;
  const applyScratch = await acquireRunScratch({ prefix: 'devkit-devbuild-apply' });
  try {
    const applied = await (input.apply ?? nodeSurfaceApply(runtime))({
      version: input.build.version,
      suiteRoot: input.build.suiteRoot,
      scratchRoot: applyScratch.root,
      targetRoot: where.targetRoot,
      devBuildHash: input.build.buildHash,
      ...(where.homeDirectory ? { homeDirectory: where.homeDirectory } : {}),
    });
    if (!applied.ok) {
      throw new Error(`dev-delivery-apply-failed: ${applied.detail}`);
    }
  } finally {
    await applyScratch.release();
  }

  const record: NodeDevBuildRecord = {
    schema: 'node-dev-delivery/v1',
    buildHash: input.build.buildHash,
    generationName: input.build.generationName,
    baseVersion: input.build.version,
    installedAt: new Date().toISOString(),
    previousReleaseVersion,
    previousBinarySha256,
    holdCreatedByDevDelivery,
    sourceLabel: input.sourceLabel ?? 'working-tree',
  };
  await writeNodeDevBuild(paths.stateRoot, record);
  if (holdCreatedByDevDelivery) {
    await holdNodeSurface({
      stateRoot: paths.stateRoot,
      reason: `dev-build ${input.build.buildHash.slice(0, 12)} active; restore signed release with bun run dev:restore`,
      version: input.build.version,
    });
  }
  await cleanupDevGenerations(paths.libraryRoot, input.build.generationName);

  return {
    status: 'delivered',
    buildHash: input.build.buildHash,
    generationName: input.build.generationName,
    version: input.build.version,
    previousReleaseVersion,
    holdCreatedByDevDelivery,
  };
}

/** Restore a local node surface (or isolated `targetRoot`) back to its signed release. */
export async function restoreLocalDevBuild(input: {
  confirm: boolean;
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
  euid?: number;
  runUpdate?: typeof runNodeUpdate;
}): Promise<{
  status: 'dry-run' | 'restored' | 'already-release';
  restoredVersion: string | null;
  removedDevGenerations: string[];
  releasedHold: boolean;
}> {
  const { where, paths } = resolveDevDeliveryPaths(input);
  const record = await readNodeDevBuild(paths.stateRoot);
  const devActive = await isDevGenerationActive(paths.libraryRoot);

  if (record === null && !devActive) {
    return {
      status: 'already-release',
      restoredVersion: await readInstalledAppsVersion(paths.libraryRoot),
      removedDevGenerations: [],
      releasedHold: false,
    };
  }
  if (!input.confirm) {
    return {
      status: 'dry-run',
      restoredVersion: record?.previousReleaseVersion ?? null,
      removedDevGenerations: [],
      releasedHold: false,
    };
  }

  if (record?.previousReleaseVersion && record.previousBinarySha256) {
    const prevBinaryPath = path.join(
      paths.libraryRoot,
      record.previousReleaseVersion,
      NODE_MULTICALL_BINARY,
    );
    const actualPrevSha = await fileSha256OrNull(prevBinaryPath);
    if (actualPrevSha !== null && actualPrevSha !== record.previousBinarySha256) {
      throw new Error(
        `dev-restore-signed-binary-mismatch: ${prevBinaryPath} sha256 ${actualPrevSha} differs from recorded ${record.previousBinarySha256}`,
      );
    }
  }

  const priorHold = await readNodeSurfaceHold(paths.stateRoot);
  const preserveManualHold =
    priorHold !== null && record?.holdCreatedByDevDelivery === false;
  let temporarilyReleased = false;
  if (priorHold !== null) {
    temporarilyReleased = await releaseNodeSurfaceHold(paths.stateRoot);
  }

  const restorePriorHold = async (): Promise<void> => {
    if (priorHold !== null) {
      await holdNodeSurface({
        stateRoot: paths.stateRoot,
        reason: priorHold.reason,
        version: priorHold.version ?? null,
      });
    }
  };

  /* The signed update removes dev generations itself; the report names every one that went. */
  const devGenerationsBefore = await listDevGenerations(paths.libraryRoot);
  try {
    const updateResult = await (input.runUpdate ?? runNodeUpdate)({
      ...where,
      ...(input.euid !== undefined ? { euid: input.euid } : {}),
      request: { mode: 'apply' },
    });
    if (!['updated', 'current'].includes(updateResult.status)) {
      throw new Error(
        `dev-restore-update-failed: signed update returned ${updateResult.status} (${updateResult.detail})`,
      );
    }
    if (await isDevGenerationActive(paths.libraryRoot)) {
      throw new Error(
        'dev-restore-still-active: signed update completed without moving active generation off dev slot',
      );
    }
  } catch (error) {
    if (temporarilyReleased) {
      await restorePriorHold();
    }
    throw error;
  }

  if (preserveManualHold) {
    await restorePriorHold();
  }

  await removeNodeDevBuild(paths.stateRoot);
  await cleanupDevGenerations(paths.libraryRoot);
  const remaining = new Set(await listDevGenerations(paths.libraryRoot));
  const removedDevGenerations = devGenerationsBefore.filter(
    (name) => !remaining.has(name),
  );
  const restoredVersion = await readInstalledAppsVersion(paths.libraryRoot);
  return {
    status: 'restored',
    restoredVersion,
    removedDevGenerations,
    releasedHold: temporarilyReleased && !preserveManualHold,
  };
}
