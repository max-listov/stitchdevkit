import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { INSTALLED_COMMANDS } from '../node/commands/commands.ts';
import { renameRouteLogOwner } from '../node/logs/log-generation-rename.ts';
import { residentInstallTransaction } from '../node/resident/install-transaction.ts';
import type { NodeRouteDomainPolicy } from '../node/route/domain-policy.ts';
import { createDefaultNginxFragmentDriver } from '../node/route/driver.ts';
import { computeProjectRouteLogDigestMappings } from '../node/route/logging.ts';
import { takeOlderSettings } from '../node/settings/change.ts';
import { nodeFolders } from '../node/settings/folders.ts';
import { formatDevGenerationName } from '../node/update/dev-build.ts';
import { registerInstalledDevkit } from '../node/update/program-registration.ts';
import { NodeUpdateRefusal } from '../node/update/refusal.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { readHostAppsCatalog } from './catalog.ts';
import type {
  HostAppsInstallInput,
  HostAppsInstallReceipt,
  SurfaceBinary,
} from './install/contract.ts';
import { prepareDarwinServices } from './install/darwin-units.ts';
import { retireEarlierCommand } from './install/earlier-command.ts';
import { prepareLinuxServices } from './install/linux-units.ts';
import { publishNodePlane } from './install/node-plane.ts';
import {
  ensureHostAppsStateRoot,
  type PlannedRouteLogRename,
  readPackageVersion,
  resolveInstalledProfile,
} from './install/profile.ts';
import {
  buildReceipt,
  commitAndReclaim,
  proveCandidate,
} from './install/prove-and-commit.ts';
import { publishNodeDocuments } from './install/publish.ts';
import { verifyResidentReader } from './install/resident-reader.ts';
import {
  assertDevkitEntryOwned,
  currentCommandNames,
  ensureGenerationBinary,
  retiredManagedCommandLinks,
} from './install/surface-binary.ts';
import {
  beginSwitch,
  installActivatesReader,
  switchSurface,
  verifyCandidateCatalog,
} from './install/switch.ts';
import { hostAppsPlatformPaths } from './paths.ts';

/** Migrates route-log ledgers inside an active switch and registers a reverse-rename rollback. */
async function applyPlannedRouteLogRename(input: {
  stateRoot: string;
  targetRoot: string;
  rename: PlannedRouteLogRename;
  executable?: string;
  domainPolicies?: readonly NodeRouteDomainPolicy[];
  now?: () => Date;
  onRollback: (action: () => Promise<void>) => void;
}): Promise<void> {
  let configDigests:
    | ReadonlyMap<string, { readonly from: string; readonly to: string }>
    | undefined;
  if (input.targetRoot === '/') {
    const catalog = await orNullWhenAbsent(() =>
      readHostAppsCatalog(path.join(input.stateRoot, 'catalog.json')),
    );
    if (catalog !== null) {
      const effective = await createDefaultNginxFragmentDriver(
        input.executable,
      ).effectiveConfig();
      if (effective.status === 'ok') {
        try {
          configDigests = computeProjectRouteLogDigestMappings({
            deployments: catalog.deployments,
            from: input.rename.from,
            to: input.rename.to,
            ownership: input.rename.ownership,
            ...(input.domainPolicies ? { domainPolicies: input.domainPolicies } : {}),
            effectiveConfig: effective.text,
            capturedAt: (input.now ?? (() => new Date()))().toISOString(),
          });
        } catch {
          // tolerates: malformed nginx effective config; writerRevision still migrates and the next deploy reseals configDigest.
        }
      }
    }
  }
  const migrated = await renameRouteLogOwner({
    stateRoot: input.stateRoot,
    from: input.rename.from,
    to: input.rename.to,
    ownership: input.rename.ownership,
    ...(configDigests ? { configDigests } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
  if (migrated.status === 'migrated') {
    const reversedDigests = configDigests
      ? new Map(
          [...configDigests.entries()].map(([sourceId, transition]) => [
            sourceId,
            { from: transition.to, to: transition.from },
          ]),
        )
      : undefined;
    input.onRollback(async () => {
      await renameRouteLogOwner({
        stateRoot: input.stateRoot,
        from: input.rename.to,
        to: input.rename.from,
        ownership: { ...input.rename.ownership, nodeId: input.rename.to },
        ...(reversedDigests ? { configDigests: reversedDigests } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
    });
    console.error(
      `→ route-log ownership renamed ${input.rename.from} -> ${input.rename.to} (${migrated.updatedSources.length} ledger(s)${migrated.movedSecurity ? ', security ledger moved' : ''})`,
    );
  }
}

/**
 * Every command this installer compiles into a binary, by the name it lands
 * under.
 *
 * Exported so the gate that *runs* them reads the same list the installer
 * writes: two commands once shipped without an entry point, printing nothing
 * and exiting zero, because the only thing anybody ever exercised was the
 * function inside them. A list the test keeps separately would have gone stale
 * the same way.
 */

export const INSTALLED_COMMAND_SOURCES: Readonly<Record<string, string>> =
  Object.fromEntries(INSTALLED_COMMANDS.map((entry) => [entry.command, entry.source]));

export const NODE_MULTICALL_BINARY = 'stitchdevkit-node';
export const NODE_MULTICALL_SOURCE = 'release/src/node/commands/multicall-cli.js';
/** The program that compiles the node's one executable; see its header for the options. */
export const NODE_MULTICALL_COMPILER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../node/commands/multicall-compile.js',
);

/** The names of the node's one executable, handed to the stages that lay it out. */
const SURFACE: SurfaceBinary = {
  binary: NODE_MULTICALL_BINARY,
  source: NODE_MULTICALL_SOURCE,
  compiler: NODE_MULTICALL_COMPILER,
  commands: Object.keys(INSTALLED_COMMAND_SOURCES),
};

export async function installHostApps(input: HostAppsInstallInput) {
  const paths = hostAppsPlatformPaths({
    platform: input.platform ?? process.platform,
    targetRoot: path.resolve(input.targetRoot ?? '/'),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
  });
  return withKernelFileLock(path.join(paths.stateRoot, 'catalog.json.lock'), async () => {
    const transaction = residentInstallTransaction({
      paths,
      platform: input.platform ?? process.platform,
      restoreResident:
        path.resolve(input.targetRoot ?? '/') === '/' ||
        input.activateSystemd === true ||
        input.activateLaunchd === true,
      ...(input.systemd ? { systemd: input.systemd } : {}),
      ...(input.launchd ? { launchd: input.launchd } : {}),
    });
    try {
      return await installHostAppsUnderLock(input, transaction);
    } catch (error) {
      try {
        await transaction.recover();
      } catch (recoveryError) {
        throw new AggregateError(
          [error, recoveryError],
          'resident-install-failed-and-recovery-failed',
        );
      }
      throw error;
    }
  });
}

/**
 * One install, as the list of its stages: settle the node's profile and identity, build the
 * generation, cross into the switch, prepare units, publish candidate metadata, activate and
 * prove the reader, and only then commit.
 *
 * Everything the transaction may touch is snapshotted before the switch, so a failure anywhere
 * after `beginSwitch` puts the node back as it was. The stages live in `host-apps-install/`;
 * what they share is returned as typed stage results.
 */
async function installHostAppsUnderLock(
  input: HostAppsInstallInput,
  transaction: ReturnType<typeof residentInstallTransaction>,
): Promise<HostAppsInstallReceipt> {
  const platform = input.platform ?? process.platform;
  const targetRoot = path.resolve(input.targetRoot ?? '/');
  const paths = hostAppsPlatformPaths({
    platform,
    targetRoot,
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
  });
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) {
    throw new Error('host-apps-installer-requires-posix-owner-identity');
  }
  await ensureHostAppsStateRoot(paths.stateRoot, { uid, gid });
  const version = await readPackageVersion(input.packageRoot);
  input.signal?.throwIfAborted();
  if (input.expectedAuthority && input.expectedAuthority.version !== version)
    throw new NodeUpdateRefusal('installer-version-mismatch');
  /* What older versions keep in files of their own becomes the node's settings first: its profile is read from there. */
  await takeOlderSettings(
    nodeFolders({
      platform,
      targetRoot,
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    }),
  );
  const { profile, identity, residentReadInstalled, capabilityIds, routeLogRename } =
    await resolveInstalledProfile({ installer: input, platform, paths, version });
  const libraryRoot = paths.libraryRoot;
  await assertDevkitEntryOwned(paths);
  const retiredLinks = await retiredManagedCommandLinks({
    libraryRoot,
    binRoot: paths.binRoot,
    currentCommands: currentCommandNames(),
    multicallBinary: NODE_MULTICALL_BINARY,
  });
  const generationName = input.devBuildHash
    ? formatDevGenerationName(version, input.devBuildHash)
    : version;
  const versionRoot = path.join(libraryRoot, generationName);
  const executable = path.join(versionRoot, 'apps');
  await ensureGenerationBinary({
    installer: input,
    surface: SURFACE,
    libraryRoot,
    version: generationName,
    versionRoot,
    executable,
  });
  const activatesReader = installActivatesReader(input, targetRoot);
  if (activatesReader)
    await verifyCandidateCatalog({ installer: input, paths, versionRoot });
  await beginSwitch({
    installer: input,
    transaction,
    paths,
    platform,
    targetRoot,
    libraryRoot,
    profile,
    retiredLinks,
  });
  if (routeLogRename !== null) {
    await applyPlannedRouteLogRename({
      stateRoot: paths.stateRoot,
      targetRoot,
      rename: routeLogRename,
      ...(profile.routes?.executable ? { executable: profile.routes.executable } : {}),
      ...(profile.routes?.domainPolicies
        ? { domainPolicies: profile.routes.domainPolicies }
        : {}),
      ...(input.now ? { now: input.now } : {}),
      onRollback: transaction.onRollback,
    });
  }
  await switchSurface({
    paths,
    libraryRoot,
    versionRoot,
    executable,
    profile,
    retiredLinks,
  });
  const preparedServices =
    platform === 'darwin'
      ? await prepareDarwinServices({
          installer: input,
          paths,
          profile,
          targetRoot,
          versionRoot,
          version,
          uid,
          transaction,
        })
      : await prepareLinuxServices({
          installer: input,
          paths,
          profile,
          targetRoot,
          versionRoot,
          version,
          multicallBinary: NODE_MULTICALL_BINARY,
          transaction,
        });
  const documents = await publishNodeDocuments({
    paths,
    profile,
    nodeId: identity.nodeId,
    capabilityIds,
    targetRoot,
    version,
    onRollback: transaction.beforeRestore,
  });
  const plane = await publishNodePlane({
    installer: input,
    paths,
    profile,
    identity,
    platform,
    targetRoot,
    uid,
    version,
    libraryRoot,
    capabilityIds,
    residentReadInstalled,
    bootUnit: preparedServices.bootUnit,
    updateTimer: preparedServices.updateTimer,
    readServiceUnit: preparedServices.readServiceUnit,
  });
  const services = await preparedServices.activate();
  const residentReadActivation = await verifyResidentReader({
    installer: input,
    paths,
    activatesReader,
    activation: services.residentReadActivation,
  });
  await proveCandidate({
    installer: input,
    paths,
    platform,
    targetRoot,
    version,
    activatesReader,
    residentPid: residentReadActivation.pid,
  });
  const reclaimedSurfaces = await commitAndReclaim({ transaction, libraryRoot, profile });
  await retireEarlierCommand({
    targetRoot,
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
  });
  const installedDevkit = paths.nodeReleaseExecutables.devkit;
  if (installedDevkit !== undefined) {
    registerInstalledDevkit({
      commandPath: installedDevkit,
      targetRoot,
      scope: 'node',
      ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    });
  }
  return buildReceipt({
    paths,
    surface: SURFACE,
    libraryRoot,
    versionRoot,
    version,
    profile,
    identity,
    documents,
    plane,
    bootUnit: services.bootUnit,
    updateTimer: services.updateTimer,
    updateScheduler: services.updateScheduler,
    readServiceUnit: services.readServiceUnit,
    residentReadActivation,
    reclaimedSurfaces,
  });
}
