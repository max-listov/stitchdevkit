import path from 'node:path';
import { NODE_MULTICALL_BINARY } from '../../packages/sdk/release/src/host-apps/install.ts';
import { hostAppsPlatformPaths } from '../../packages/sdk/release/src/host-apps/paths.ts';
import { readInstalledAppsVersion } from '../../packages/sdk/release/src/node/commands/export-inventory.ts';
import { takeOlderSettings } from '../../packages/sdk/release/src/node/settings/change.ts';
import { nodeFolders } from '../../packages/sdk/release/src/node/settings/folders.ts';
import {
  NodeSettingsRefusal,
  readNodeSettings,
} from '../../packages/sdk/release/src/node/settings/node-settings.ts';
import { readOlderFiles } from '../../packages/sdk/release/src/node/settings/older-copies.ts';
import { withNodeStateLock } from '../../packages/sdk/release/src/node/state-lock.ts';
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
import { describeFailure } from '../../packages/sdk/release/src/terminal/failure-text.ts';
import { observeNodeTrafficSwitch } from '../../packages/sdk/release/src/traffic-switch/node-answer.ts';
import {
  hostTrafficSwitchArchitecture,
  type TrafficSwitchArchitecture,
  type TrafficSwitchAsset,
} from '../../packages/sdk/release/src/traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../../packages/sdk/release/src/traffic-switch/node-layout.ts';
import { assessTrafficSwitchDrift } from '../../packages/sdk/release/src/traffic-switch/node-reconcile.ts';
import { fileSha256OrNull } from '../../packages/sdk/src/file-sha256.ts';
import { lstatOrNull } from '../../packages/sdk/src/fs-presence.ts';
import { nodeTargetRoot } from '../../packages/sdk/src/node-target-root.ts';
import { acquireRunScratch } from '../../packages/sdk/src/run-scratch.ts';
import { assertCommandByName, type readCommandByName } from './command-by-name.ts';
import {
  assertDeliveryFoldersWritable,
  assertDevDeliveryTarget,
} from './delivery-target.ts';
import type { PackedDevBuild } from './pack.ts';
import { deliveryStages } from './stage-report.ts';

/** Whether the node declares the switch, also while its settings lie in the files of an older version. */
async function declaresTrafficSwitch(settingsDirectory: string): Promise<boolean> {
  try {
    return readNodeSettings(
      settingsDirectory,
      (settings) => settings['traffic-switch'] !== undefined,
    );
  } catch (error) {
    if (
      !(error instanceof NodeSettingsRefusal) ||
      error.code !== 'node-settings-not-moved'
    )
      throw error;
    return (await readOlderFiles(settingsDirectory)).some(({ values }) =>
      values.some(({ name }) => name === 'traffic-switch'),
    );
  }
}

async function assertDeliveredTrafficSwitch(input: {
  layout: TrafficSwitchNodeLayout;
  expectedSha256: string | null;
  outcome: string | undefined;
  generationName: string;
  assess?: typeof assessTrafficSwitchDrift;
}): Promise<void> {
  if (input.outcome?.startsWith('refused ')) {
    throw new Error(
      `dev-delivery-traffic-switch-failed: ${input.outcome.slice('refused '.length)} (DevKit dev build ${input.generationName} was installed and recorded)`,
    );
  }
  const drift = await (input.assess ?? assessTrafficSwitchDrift)({
    layout: input.layout,
    expectedSha256: input.expectedSha256,
  });
  if (drift.status === 'drifted') {
    throw new Error(
      `dev-delivery-traffic-switch-failed: ${drift.detail} (DevKit dev build ${input.generationName} was installed and recorded)`,
    );
  }
}

async function assertRestoredTrafficSwitch(input: {
  layout: TrafficSwitchNodeLayout;
  restoredVersion: string | null;
  observe?: typeof observeNodeTrafficSwitch;
}): Promise<string | undefined> {
  let observed: Awaited<ReturnType<typeof observeNodeTrafficSwitch>>;
  try {
    observed = await (input.observe ?? observeNodeTrafficSwitch)(input.layout);
  } catch (error) {
    throw new Error(
      `dev-restore-traffic-switch-failed: ${describeFailure(error)} (DevKit signed release was restored)`,
      { cause: error },
    );
  }
  if (observed.status === 'undeclared') {
    const files = [
      input.layout.binary,
      input.layout.socketUnitFile,
      input.layout.controlSocketUnitFile,
      input.layout.serviceUnitFile,
    ];
    const present = await Promise.all(
      files.map(async (file) => (await lstatOrNull(file)) !== null),
    );
    if (present.some(Boolean)) {
      throw new Error(
        'dev-restore-traffic-switch-failed: traffic switch files remain after restore without a declaration (DevKit signed release was restored)',
      );
    }
    return undefined;
  }
  if (observed.status === 'silent') {
    throw new Error(
      `dev-restore-traffic-switch-failed: declared traffic switch does not answer after restore (${observed.detail}) (DevKit signed release was restored)`,
    );
  }
  if (input.restoredVersion !== null && observed.version !== input.restoredVersion) {
    throw new Error(
      `dev-restore-traffic-switch-failed: declared traffic switch still reports ${observed.version} instead of restored ${input.restoredVersion} (DevKit signed release was restored)`,
    );
  }
  return `answering ${observed.version}`;
}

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

const DEV_DELIVERY_NODE_LOCK_WAIT_MS = 120_000;

/** Deliver a packed tree dev build to a local node surface (or isolated `targetRoot`). */
export async function deliverDevBuildLocally(input: {
  build: PackedDevBuild;
  confirm: boolean;
  allowProduction?: boolean;
  sourceLabel?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  targetRoot?: string;
  homeDirectory?: string;
  runtime?: string;
  lockWaitMs?: number;
  apply?: ReturnType<typeof nodeSurfaceApply>;
  trafficSwitch?: TrafficSwitchAsset;
  resolveTrafficSwitch?: (arch: TrafficSwitchArchitecture) => Promise<TrafficSwitchAsset>;
  trafficSwitchLayout?: TrafficSwitchNodeLayout;
  assessTrafficSwitch?: typeof assessTrafficSwitchDrift;
  /** Which `devkit` a terminal starts; without it, only a delivery to the machine's own root asks. */
  readCommandByName?: typeof readCommandByName;
  /** Takes the lines that say what the delivery is doing (`deliveryStages`). */
  report?: (line: string) => void;
}): Promise<{
  status: 'dry-run' | 'delivered';
  buildHash: string;
  generationName: string;
  version: string;
  previousReleaseVersion: string | null;
  holdCreatedByDevDelivery: boolean;
  trafficSwitch?: string | { declared: boolean; platform: NodeJS.Platform; arch: string };
  /** The `devkit` a login shell of the account starts. */
  commandByName?: string;
}> {
  const { where, paths } = resolveDevDeliveryPaths(input);
  await assertDevDeliveryTarget({
    targetRoot: where.targetRoot,
    profileFile: paths.profileFile,
    allowProduction: input.allowProduction === true,
  });
  const settings = nodeFolders(where);
  await assertDeliveryFoldersWritable([
    settings.config,
    settings.state,
    paths.stateRoot,
    paths.libraryRoot,
    paths.binRoot,
  ]);

  const switchLayout =
    input.trafficSwitchLayout ??
    trafficSwitchNodeLayout({ targetRoot: where.targetRoot });
  const manageTrafficSwitch =
    where.platform === 'linux' &&
    (where.targetRoot === '/' || input.trafficSwitchLayout !== undefined);

  if (!input.confirm) {
    const existingDev = await readNodeDevBuild(paths.stateRoot);
    const currentVersion = await readInstalledAppsVersion(paths.libraryRoot);
    const devCurrentlyActive = await isDevGenerationActive(paths.libraryRoot);
    const previousReleaseVersion = devCurrentlyActive
      ? existingDev !== null
        ? existingDev.previousReleaseVersion
        : currentVersion
      : currentVersion;
    const declared =
      where.platform === 'linux' &&
      (await declaresTrafficSwitch(switchLayout.settingsDirectory));
    return {
      status: 'dry-run',
      buildHash: input.build.buildHash,
      generationName: input.build.generationName,
      version: input.build.version,
      previousReleaseVersion,
      holdCreatedByDevDelivery: false,
      trafficSwitch: {
        declared,
        platform: where.platform,
        arch: input.arch ?? process.arch,
      },
    };
  }

  /* The version being delivered reads only `settings.json`; the one it replaces keeps its own files. */
  await takeOlderSettings(settings);
  let trafficSwitch = input.trafficSwitch;
  if (
    trafficSwitch === undefined &&
    input.resolveTrafficSwitch !== undefined &&
    manageTrafficSwitch &&
    (await declaresTrafficSwitch(switchLayout.settingsDirectory))
  ) {
    const targetArch = hostTrafficSwitchArchitecture(input.arch);
    if (targetArch === null) {
      throw new Error(
        `traffic-switch-architecture-unknown: ${input.arch ?? process.arch}`,
      );
    }
    trafficSwitch = await input.resolveTrafficSwitch(targetArch);
  }

  const runtime = input.runtime ?? process.execPath;
  /* Serialize with scheduled `node-update` and plant the surface hold before switching generations. */
  return withNodeStateLock(
    {
      stateRoot: paths.stateRoot,
      name: 'node-update',
      waitMs: input.lockWaitMs ?? DEV_DELIVERY_NODE_LOCK_WAIT_MS,
    },
    async () => {
      const existingDev = await readNodeDevBuild(paths.stateRoot);
      const currentVersion = await readInstalledAppsVersion(paths.libraryRoot);
      const devCurrentlyActive = await isDevGenerationActive(paths.libraryRoot);
      const previousReleaseVersion = devCurrentlyActive
        ? existingDev !== null
          ? existingDev.previousReleaseVersion
          : currentVersion
        : currentVersion;
      const previousBinarySha256 =
        existingDev !== null
          ? existingDev.previousBinarySha256
          : previousReleaseVersion
            ? await fileSha256OrNull(
                path.join(
                  paths.libraryRoot,
                  previousReleaseVersion,
                  NODE_MULTICALL_BINARY,
                ),
              )
            : null;

      /* Fail closed if an existing manual surface-hold.json is corrupt so restore cannot destroy it. */
      const existingHold = await readNodeSurfaceHold(paths.stateRoot);
      const holdCreatedByDevDelivery = existingDev
        ? existingDev.holdCreatedByDevDelivery
        : existingHold === null;
      const holdReason = `dev-build ${input.build.buildHash.slice(0, 12)} active; restore signed release with bun run dev:restore`;
      const createdHoldBeforeApply = holdCreatedByDevDelivery && existingHold === null;
      if (createdHoldBeforeApply) {
        await holdNodeSurface({
          stateRoot: paths.stateRoot,
          reason: holdReason,
          version: input.build.version,
        });
      }

      const applyScratch = await acquireRunScratch({ prefix: 'devkit-devbuild-apply' });
      const stages = deliveryStages(input.report ?? (() => {}));
      let switchOutcome: string | undefined;
      try {
        const applied = await (input.apply ?? nodeSurfaceApply(runtime))({
          version: input.build.version,
          suiteRoot: input.build.suiteRoot,
          ...(input.build.tarballPath ? { archivePath: input.build.tarballPath } : {}),
          ...(input.build.treePackages ? { treePackages: input.build.treePackages } : {}),
          ...(trafficSwitch ? { trafficSwitch } : {}),
          scratchRoot: applyScratch.root,
          targetRoot: where.targetRoot,
          devBuildHash: input.build.buildHash,
          onStage: stages.onStage,
          ...(where.homeDirectory ? { homeDirectory: where.homeDirectory } : {}),
        });
        if (!applied.ok) {
          throw new Error(`dev-delivery-apply-failed: ${applied.detail}`);
        }
        switchOutcome = applied.trafficSwitch;
      } catch (error) {
        if (createdHoldBeforeApply) {
          try {
            await releaseNodeSurfaceHold(paths.stateRoot);
          } catch {
            // tolerates: hold cleanup failure during rollback must not mask the original apply error.
          }
        }
        throw error;
      } finally {
        stages.stop();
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
      if (holdCreatedByDevDelivery && !createdHoldBeforeApply) {
        await holdNodeSurface({
          stateRoot: paths.stateRoot,
          reason: holdReason,
          version: input.build.version,
        });
      }
      await cleanupDevGenerations(paths.libraryRoot, input.build.generationName);
      if (manageTrafficSwitch) {
        await assertDeliveredTrafficSwitch({
          layout: switchLayout,
          expectedSha256: trafficSwitch?.sha256 ?? null,
          outcome: switchOutcome,
          generationName: input.build.generationName,
          ...(input.assessTrafficSwitch ? { assess: input.assessTrafficSwitch } : {}),
        });
      }

      const commandByName = await assertCommandByName({
        targetRoot: where.targetRoot,
        installed: paths.nodeReleaseExecutables.devkit,
        ...(input.readCommandByName ? { read: input.readCommandByName } : {}),
      });

      return {
        status: 'delivered',
        buildHash: input.build.buildHash,
        generationName: input.build.generationName,
        version: input.build.version,
        previousReleaseVersion,
        holdCreatedByDevDelivery,
        ...(switchOutcome !== undefined && switchOutcome !== 'absent'
          ? { trafficSwitch: switchOutcome }
          : {}),
        ...(commandByName === undefined ? {} : { commandByName }),
      };
    },
  );
}

/** Restore a local node surface (or isolated `targetRoot`) back to its signed release. */
export async function restoreLocalDevBuild(input: {
  confirm: boolean;
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
  euid?: number;
  runUpdate?: typeof runNodeUpdate;
  trafficSwitchLayout?: TrafficSwitchNodeLayout;
  observeTrafficSwitch?: typeof observeNodeTrafficSwitch;
}): Promise<{
  status: 'dry-run' | 'restored' | 'already-release';
  restoredVersion: string | null;
  removedDevGenerations: string[];
  releasedHold: boolean;
  trafficSwitch?: string;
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
      /* The latest signed release, which only the update asks for; not the one that was here before. */
      restoredVersion: null,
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
  const checkTrafficSwitch =
    where.platform === 'linux' &&
    (where.targetRoot === '/' || input.trafficSwitchLayout !== undefined);
  const restoredSwitch = checkTrafficSwitch
    ? await assertRestoredTrafficSwitch({
        layout:
          input.trafficSwitchLayout ??
          trafficSwitchNodeLayout({ targetRoot: where.targetRoot }),
        restoredVersion,
        ...(input.observeTrafficSwitch ? { observe: input.observeTrafficSwitch } : {}),
      })
    : undefined;
  return {
    status: 'restored',
    restoredVersion,
    removedDevGenerations,
    releasedHold: temporarilyReleased && !preserveManualHold,
    ...(restoredSwitch !== undefined ? { trafficSwitch: restoredSwitch } : {}),
  };
}
