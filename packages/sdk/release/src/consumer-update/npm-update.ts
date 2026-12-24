import { mkdir, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { withExclusiveLock, writeFileAtomic } from 'stitchkit/files';
import { loadSelf } from '../../../src/accountability/inspect.ts';
import {
  ambientEnvironmentWithoutInspector,
  requireExitZero,
  runFiniteCommand,
} from '../../../src/command.ts';
import { assertConsumerSdkDependencies } from '../../../src/consumer-sdk-dependencies.ts';
import { INSTALL_COMMAND_TIMEOUT_MS } from '../../../src/consumer-update/budgets.ts';
import {
  followThroughUpdate,
  shellCommandRunner,
} from '../../../src/consumer-update/follow-through.ts';
import {
  invalidGateDeclarationMessage,
  missingGateDeclarationMessage,
} from '../../../src/consumer-update/install.ts';
import { orderInstallRootsDeepestFirst } from '../../../src/consumer-update/install-order.ts';
import {
  diffQualityPluginSnapshot,
  snapshotQualityPluginDirectory,
} from '../../../src/consumer-update/mechanical-plugins-migration.ts';
import {
  CONSUMER_UPDATE_LOCK_FILE,
  CONSUMER_UPDATE_LOCK_OPTIONS,
} from '../../../src/consumer-update/owner-state.ts';
import { assertConsumerPath } from '../../../src/consumer-update/paths.ts';
import { qualityPluginsCommandIn } from '../../../src/consumer-update/plan.ts';
import { scanConsumerReferences } from '../../../src/consumer-update/stale-references.ts';
import { inspectConsumerUpdateAdoptionRequirement } from '../../../src/consumer-update/transaction.ts';
import { warmWorkspaceTarballCache } from '../../../src/consumer-update/workspace-tarballs.ts';
import { statOrNull } from '../../../src/fs-presence.ts';
import {
  ACTION_REQUIRED_EXIT,
  acquireRunScratch,
  DEVKIT_PACKAGE_NAME,
  runConsumerMechanicalMigrations,
  verifyInstalledRelease,
} from '../../../src/index.ts';
import {
  cleanupLegacyFormsForPackage,
  removeEmptyDir,
} from '../../../src/legacy-consumer-cleanup.ts';
import type { GithubReleasesNodeUpdateSource } from '../node/update/source-github-releases.ts';
import { pruneDependencyStore } from './dependency-store.ts';
import { DEFAULT_NPM_REGISTRY, verifySignedNpmArchive } from './npm-signed-archive.ts';
import {
  assertNoLeftoverNpmBackup,
  type CreatedNpmUpdateBackup,
  commitAndRemoveNpmUpdateBackup,
  createNpmUpdateBackup,
  recoverLeftoverNpmBackups,
  restoreNpmUpdateBackup,
} from './npm-update-backup.ts';
import { buildNpmUpdatePlan, type ConsumerNpmPlan } from './npm-update-plan.ts';
import {
  actionRequiredDetail,
  type ConsumerUpdateRunResult,
  incompleteUpdateDetail,
} from './run-contract.ts';
import { type ConsumerUpdateRun, runResult } from './run-state.ts';
import { atUpdateStep, withUpdateRuntime } from './update-runtime.ts';

const INSTALL_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;

function bunInstallEnvironment(temporary: string, registry?: string) {
  return ambientEnvironmentWithoutInspector({
    BUN_TMPDIR: temporary,
    ...(registry ? { BUN_INSTALL_CACHE_DIR: path.join(temporary, 'cache') } : {}),
  });
}

async function runBunInstall(input: {
  bunExecutable: string;
  installRoot: string;
  temporary: string;
  frozen: boolean;
  registry?: string;
  signal?: AbortSignal;
}): Promise<void> {
  await mkdir(input.temporary, { recursive: true });
  const argv: [string, ...string[]] = [
    input.bunExecutable,
    'install',
    ...(input.frozen ? ['--frozen-lockfile'] : []),
    ...(input.registry ? ['--registry', input.registry] : []),
  ];
  const result = await runFiniteCommand({
    argv,
    cwd: input.installRoot,
    environment: bunInstallEnvironment(input.temporary, input.registry),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: INSTALL_OUTPUT_MAX_BYTES } },
    timeoutMs: INSTALL_COMMAND_TIMEOUT_MS,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  requireExitZero(result, argv.join(' '));
}

async function applyNpmTransaction(
  plan: ConsumerNpmPlan,
  options: { bunExecutable: string; registry?: string; signal?: AbortSignal },
): Promise<{ integrity: string }> {
  /* Before anything changes: the archive the registry serves is the signed one, or nothing is installed. */
  const signedIntegrity = await verifySignedNpmArchive({
    signed: plan.signedArchive,
    registry: options.registry ?? DEFAULT_NPM_REGISTRY,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const scratch = await acquireRunScratch({ prefix: 'consumer-npm-update' });
  const installRoots = orderInstallRootsDeepestFirst(plan.installRoots);
  const snapshotFiles = [
    ...plan.manifestUpdates.map((entry) => entry.file),
    ...installRoots.map((installRoot) => path.join(installRoot, 'bun.lock')),
    ...(plan.retireReceiptPath ? [plan.retireReceiptPath] : []),
    ...(plan.retireArchivePath ? [plan.retireArchivePath] : []),
  ];
  let backup: CreatedNpmUpdateBackup | null = null;

  try {
    backup = await createNpmUpdateBackup({
      consumerRoot: plan.consumerRoot,
      targetVersion: plan.targetVersion,
      files: snapshotFiles,
      installRoots,
    });

    for (const entry of backup.moduleTargets) {
      if (entry.existed) {
        await rename(entry.modulesPath, entry.backupPath);
      }
    }

    for (const entry of plan.manifestUpdates) {
      await assertConsumerPath(plan.consumerRoot, entry.file, 'package manifest');
      await writeFileAtomic(entry.file, entry.nextContent);
    }
    if (plan.retireReceiptPath) {
      await rm(plan.retireReceiptPath, { force: true });
    }
    if (plan.retireArchivePath) {
      await rm(plan.retireArchivePath, { force: true });
      const archiveDir = path.dirname(plan.retireArchivePath);
      if (
        archiveDir !== plan.consumerRoot &&
        archiveDir.startsWith(`${plan.consumerRoot}${path.sep}`)
      ) {
        await removeEmptyDir(archiveDir);
      }
    }

    for (const [index, installRoot] of installRoots.entries()) {
      const temporary = path.join(scratch.root, `bun-tmp-${index}`);
      const where = path.relative(plan.consumerRoot, installRoot) || '.';
      await atUpdateStep(`archives of ${where} into the cache`, () =>
        warmWorkspaceTarballCache({
          consumerRoot: plan.consumerRoot,
          installRoot,
          bunExecutable: options.bunExecutable,
          temporary,
          environment: bunInstallEnvironment(temporary, options.registry),
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
      for (const frozen of [false, true])
        await atUpdateStep(
          `bun install${frozen ? ' --frozen-lockfile' : ''} in ${where}`,
          () =>
            runBunInstall({
              bunExecutable: options.bunExecutable,
              installRoot,
              temporary,
              frozen,
              ...(options.registry ? { registry: options.registry } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
            }),
        );
      /* The isolated linker keeps every version it ever installed; what this install no longer names goes. */
      await pruneDependencyStore({ root: installRoot });
    }

    const verified = await verifyInstalledRelease({ root: plan.consumerRoot });
    if (
      verified.source !== 'npm' ||
      verified.version !== plan.targetVersion ||
      verified.devDelivery !== undefined
    ) {
      throw new Error(
        `consumer-update-npm-verification-mismatch: expected npm ${plan.targetVersion}, got ${verified.source} ${verified.version}${verified.source === 'npm' && verified.devDelivery !== undefined ? ' (preview still active)' : ''}`,
      );
    }
    if (verified.integrity !== signedIntegrity) {
      throw new Error(
        `consumer-update-npm-lock-integrity-mismatch: bun.lock records ${verified.integrity} for ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}, and the signed archive is ${signedIntegrity}; the install was rolled back`,
      );
    }
    const loaded = await loadSelf(plan.consumerRoot);
    await atUpdateStep('check of the SDK dependencies', () =>
      assertConsumerSdkDependencies(loaded, options.bunExecutable),
    );
    const committedBackup = backup;
    backup = null;
    await commitAndRemoveNpmUpdateBackup(plan.consumerRoot, committedBackup.backupRoot);
    if (plan.cleanupLegacyDevkit) {
      await cleanupLegacyFormsForPackage(plan.consumerRoot, DEVKIT_PACKAGE_NAME, {
        removeLegacyPreviewArchive: true,
      });
    }
    return { integrity: verified.integrity };
  } catch (error) {
    if (backup !== null) {
      try {
        await restoreNpmUpdateBackup(
          plan.consumerRoot,
          backup.backupRoot,
          backup.journal,
        );
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'consumer-update-npm-rollback-failed',
          { cause: error },
        );
      }
    }
    throw error;
  } finally {
    await scratch.release();
  }
}

/**
 * Update or migrate a consumer to a pinned public npm `stitchdevkit` release on machines using
 * signed GitHub Releases (`surfaceUpdateSource.kind === 'github-releases'`) without a local
 * private `origin-profile.json`.
 */
/**
 * What an update that moves nothing says instead of `updated X -> X`.
 *
 * Without `--version` the target is GitHub's answer for the latest public release, and GitHub serves
 * that answer from a cache (`max-age=60` when it was measured): a consumer updated in the minute after
 * a publication was told `updated 0.318.0 -> 0.318.0` while npm already served 0.318.1, and read it as
 * an update. So the line names where the version came from and how to take a release just published.
 */
function unchangedVersionNote(
  plan: Pick<
    ConsumerNpmPlan,
    | 'mode'
    | 'installedVersion'
    | 'targetVersion'
    | 'retireReceiptPath'
    | 'cleanupLegacyDevkit'
  >,
  requestedVersion: string | undefined,
): string | null {
  if (
    plan.mode !== 'npm-update' ||
    plan.retireReceiptPath !== null ||
    plan.cleanupLegacyDevkit ||
    plan.installedVersion !== plan.targetVersion
  )
    return null;
  const current = `already at public npm ${DEVKIT_PACKAGE_NAME} ${plan.targetVersion}`;
  return requestedVersion !== undefined
    ? `${current}, the version asked for`
    : `${current}, the latest public release GitHub answered; GitHub caches that answer for about a minute after a release is published, so one published since is taken with --version X.Y.Z`;
}

export async function runPublicNpmConsumerUpdate(
  run: ConsumerUpdateRun,
  githubSource: GithubReleasesNodeUpdateSource,
  stateRoot?: string,
): Promise<ConsumerUpdateRunResult> {
  const { input, request } = run;
  const requirement = await inspectConsumerUpdateAdoptionRequirement(run.consumerRoot);
  if (requirement !== null) {
    return runResult(
      run,
      'adoption-required',
      requirement.requirement === 'missing-gate-declaration'
        ? await missingGateDeclarationMessage(run.consumerRoot)
        : invalidGateDeclarationMessage(run.consumerRoot),
      requirement,
    );
  }

  if (request.check) {
    const consumerRoot = await realpath(run.consumerRoot);
    run.consumerRoot = consumerRoot;
    await assertNoLeftoverNpmBackup(consumerRoot);
    const plan = await buildNpmUpdatePlan(run, githubSource, stateRoot);
    const manifestsSummary = plan.manifestUpdates
      .map((entry) => entry.relative)
      .join(', ');
    const retiredItems = [
      ...(plan.retireReceiptPath
        ? [path.relative(plan.consumerRoot, plan.retireReceiptPath)]
        : []),
      ...(plan.retireArchivePath
        ? [path.relative(plan.consumerRoot, plan.retireArchivePath)]
        : []),
    ];
    run.npmRelease = { version: plan.targetVersion, integrity: null };
    run.appliedMigrations = await runConsumerMechanicalMigrations({
      consumerRoot: plan.consumerRoot,
      mode: 'dry-run',
      includePassport: true,
    });
    run.exitCode = 0;
    const unchanged = unchangedVersionNote(plan, request.version);
    const action =
      plan.mode === 'migrate-from-origin'
        ? `preview: migrate ${plan.installedVersion} (origin-suite) -> public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
        : unchanged !== null
          ? `preview: ${unchanged}; it would be reinstalled and verified`
          : plan.mode === 'npm-update'
            ? plan.installedVersion === null
              ? `preview: switch ${DEVKIT_PACKAGE_NAME} to public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
              : plan.retireReceiptPath !== null &&
                  plan.installedVersion === plan.targetVersion
                ? `preview: switch ${DEVKIT_PACKAGE_NAME} from preview to public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
                : `preview: update public npm ${DEVKIT_PACKAGE_NAME} ${plan.installedVersion} -> ${plan.targetVersion}`
            : `preview: adopt public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`;
    const retireDetail =
      retiredItems.length > 0 ? `; retire ${retiredItems.join(', ')}` : '';
    return runResult(run, 'dry-run', `${action} (${manifestsSummary}${retireDetail})`);
  }

  run.consumerRoot = await realpath(run.consumerRoot);
  return await withUpdateRuntime(
    {
      consumerRoot: run.consumerRoot,
      ...(input.bunExecutable === undefined
        ? {}
        : { bunExecutable: input.bunExecutable }),
    },
    (bunExecutable) =>
      applyPublicNpmUpdate({ run, githubSource, stateRoot, bunExecutable }),
  );
}

/** The update itself, once it is known to be asked for: install, verify, migrate, follow through. */
async function applyPublicNpmUpdate(context: {
  run: ConsumerUpdateRun;
  githubSource: GithubReleasesNodeUpdateSource;
  stateRoot: string | undefined;
  bunExecutable: string;
}): Promise<ConsumerUpdateRunResult> {
  const { run, githubSource, stateRoot, bunExecutable } = context;
  const { input, request, consumerRoot } = run;
  const lockPath = path.join(consumerRoot, CONSUMER_UPDATE_LOCK_FILE);
  await mkdir(path.dirname(lockPath), { recursive: true });

  const { plan, applied } = await withExclusiveLock(
    lockPath,
    async () => {
      const recovery = await recoverLeftoverNpmBackups(consumerRoot);
      if (recovery.recoveredBackup !== null) {
        input.onDiagnostic?.(
          `recovered interrupted npm update backup (${recovery.recoveredBackup}) before planning`,
        );
      }
      const lockedPlan = await buildNpmUpdatePlan(run, githubSource, stateRoot);
      const appliedResult = await applyNpmTransaction(lockedPlan, {
        bunExecutable,
        ...(input.npmRegistry ? { registry: input.npmRegistry } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return { plan: lockedPlan, applied: appliedResult };
    },
    CONSUMER_UPDATE_LOCK_OPTIONS,
  );

  run.npmRelease = { version: plan.targetVersion, integrity: applied.integrity };

  const ownedFiles = [
    ...plan.manifestUpdates.map((entry) => entry.file),
    ...plan.installRoots.map((root) => path.join(root, 'bun.lock')),
  ];
  const retiredArchivePaths = plan.retireArchivePath ? [plan.retireArchivePath] : [];
  const { staleReferences } =
    plan.previousPins.length > 0 || retiredArchivePaths.length > 0
      ? await scanConsumerReferences({
          consumerRoot: plan.consumerRoot,
          previousPins: plan.previousPins,
          removedFiles: retiredArchivePaths,
          ownedFiles,
        })
      : { staleReferences: [] };

  const pluginsCommand = await qualityPluginsCommandIn(plan.consumerRoot);
  const hasInstalledQualityBin =
    pluginsCommand !== null &&
    (await statOrNull(
      path.join(plan.consumerRoot, 'node_modules', '.bin', 'devkit-quality'),
    )) !== null;

  const appliedMigrations = await runConsumerMechanicalMigrations({
    consumerRoot: plan.consumerRoot,
    mode: 'apply',
    includePassport: true,
    includeQualityPlugins: !hasInstalledQualityBin,
  });

  const pluginSnapshotBefore = hasInstalledQualityBin
    ? await snapshotQualityPluginDirectory(plan.consumerRoot)
    : null;
  const followThrough =
    hasInstalledQualityBin && pluginsCommand !== null
      ? await followThroughUpdate({
          commands: [pluginsCommand],
          cwd: plan.consumerRoot,
          progress: (line) => input.onDiagnostic?.(line),
          run: shellCommandRunner({ bunExecutable }),
        })
      : null;

  if (followThrough?.status === 'failed') {
    run.appliedMigrations = appliedMigrations;
    run.exitCode = 1;
    return runResult(
      run,
      'failed',
      incompleteUpdateDetail({ result: {}, followThrough }),
    );
  }

  if (pluginSnapshotBefore !== null) {
    const pluginMigration = await diffQualityPluginSnapshot(
      plan.consumerRoot,
      pluginSnapshotBefore,
    );
    if (pluginMigration !== null) appliedMigrations.push(pluginMigration);
  }
  run.appliedMigrations = appliedMigrations;

  if (staleReferences.length > 0) {
    run.exitCode = ACTION_REQUIRED_EXIT;
    return runResult(
      run,
      'applied-action-required',
      actionRequiredDetail({
        result: {
          staleReferences,
          verification: { nextCommands: ['devkit verify .'] },
        },
      }),
    );
  }

  run.exitCode = 0;
  const manifestsSummary = plan.manifestUpdates.map((entry) => entry.relative).join(', ');
  const unchanged = unchangedVersionNote(plan, request.version);
  const appliedSummary =
    plan.mode === 'migrate-from-origin'
      ? `migrated ${plan.installedVersion} (origin-suite) -> public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
      : unchanged !== null
        ? `${unchanged}; reinstalled`
        : plan.mode === 'npm-update'
          ? plan.installedVersion === null
            ? `switched ${DEVKIT_PACKAGE_NAME} to public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
            : plan.retireReceiptPath !== null &&
                plan.installedVersion === plan.targetVersion
              ? `switched ${DEVKIT_PACKAGE_NAME} from preview to public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`
              : `updated public npm ${DEVKIT_PACKAGE_NAME} ${plan.installedVersion} -> ${plan.targetVersion}`
          : `installed public npm ${DEVKIT_PACKAGE_NAME}@${plan.targetVersion}`;
  return runResult(
    run,
    'applied',
    `${appliedSummary} (${manifestsSummary}); verified npm lockfile and SDK dependencies`,
  );
}
