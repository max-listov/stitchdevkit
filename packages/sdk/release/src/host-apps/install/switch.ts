import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { DEVKIT_REPOSITORY } from '../../../../src/index.ts';
import {
  consumerUpdateAuthorityDeclarationFileIn,
  consumerUpdateAuthorityDescriptorFileIn,
} from '../../consumer-update/authority-descriptor.ts';
import { installedConsumerUpdateControllerFile } from '../../consumer-update/controller-install.ts';
import { NODE_COMMANDS } from '../../node/commands/commands.ts';
import { nodeObservationDeclarationFileIn } from '../../node/observation/declaration.ts';
import { nodeObservationDescriptorFileIn } from '../../node/observation/descriptor.ts';
import type { residentInstallTransaction } from '../../node/resident/install-transaction.ts';
import { readNodeSurfaceHold } from '../../node/update/hold.ts';
import { NodeUpdateRefusal } from '../../node/update/refusal.ts';
import {
  quarantineLegacyPm2RuntimeOperations,
  restoreQuarantinedLegacyPm2Operations,
} from '../../runtime/operation/operation-store.ts';
import { runtimeOwnerDeclarationFileIn } from '../../runtime/owner/owner-declaration.ts';
import { runtimeOwnerDescriptorFileIn } from '../../runtime/owner/owner-descriptor.ts';
import { nodeUnitDeclarationFile } from '../../runtime/target/unit-declarations.ts';
import type { HostAppsProfile } from '../profile.ts';
import { checkReaderCatalog } from '../reader-catalog-check.ts';
import type { HostAppsInstallInput, HostAppsPaths } from './contract.ts';
import { atomicSymlink, writeInstalledJson } from './installed-files.ts';

/** Whether this install activates the resident reader: on the host itself, or on a root a test asked to activate. */
export function installActivatesReader(
  installer: HostAppsInstallInput,
  targetRoot: string,
): boolean {
  return (
    targetRoot === '/' ||
    installer.activateSystemd === true ||
    installer.activateLaunchd === true
  );
}

/** The candidate's reader must open the catalog before anything is switched to it. */
export async function verifyCandidateCatalog(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  versionRoot: string;
}): Promise<void> {
  const candidateExecutable = path.join(input.versionRoot, 'node-read-service');
  const catalogFile = path.join(input.paths.stateRoot, 'catalog.json');
  await (input.installer.verifyCatalog ?? checkReaderCatalog)(
    candidateExecutable,
    catalogFile,
  );
}

/**
 * Every path the install may write, which the transaction snapshots so a failed install puts
 * them all back: the profile, the generation links, the units and their `wants` links on
 * Linux, the service descriptors and declarations, and the published node documents.
 */
function trackedPaths(input: {
  paths: HostAppsPaths;
  platform: NodeJS.Platform;
  targetRoot: string;
  libraryRoot: string;
  profile: HostAppsProfile;
  retiredLinks: readonly string[];
}): string[] {
  const { paths, targetRoot, libraryRoot } = input;
  const wants = (directory: string, name: string): string =>
    path.join(targetRoot, 'etc/systemd/system', directory, name);
  return [
    paths.profileFile,
    path.join(libraryRoot, 'current'),
    paths.executable,
    ...Object.values(paths.nodeReleaseExecutables),
    ...input.retiredLinks,
    ...(paths.readServiceUnit ? [paths.readServiceUnit] : []),
    ...(paths.bootUnit ? [paths.bootUnit] : []),
    ...(paths.updateUnit ? [paths.updateUnit] : []),
    ...(paths.updateTimer ? [paths.updateTimer] : []),
    ...(input.platform === 'darwin'
      ? []
      : [
          wants('multi-user.target.wants', 'stitchdevkit-node-read.service'),
          wants('multi-user.target.wants', 'stitchdevkit-apps-reconcile.service'),
          wants('timers.target.wants', 'stitchdevkit-apps-update.timer'),
        ]),
    nodeObservationDescriptorFileIn(paths.serviceRoot),
    nodeObservationDeclarationFileIn(paths.serviceRoot),
    runtimeOwnerDescriptorFileIn(paths.serviceRoot),
    runtimeOwnerDeclarationFileIn(paths.serviceRoot),
    consumerUpdateAuthorityDescriptorFileIn(paths.serviceRoot),
    consumerUpdateAuthorityDeclarationFileIn(paths.serviceRoot),
    installedConsumerUpdateControllerFile(paths),
    path.join(paths.stateRoot, 'catalog.json.reader.json'),
    path.join(paths.stateRoot, 'node-capabilities.json'),
    path.join(paths.stateRoot, 'node-surface.json'),
    path.join(paths.stateRoot, 'node-plane.json'),
    nodeUnitDeclarationFile(input.profile.stateRoot, DEVKIT_REPOSITORY),
  ];
}

/**
 * Opens the install transaction and crosses into the switch.
 *
 * A surface hold placed by the operator is checked twice, before the transaction snapshots
 * anything and again after, because the hold can arrive while the snapshot is being taken.
 * `onSwitch` tells the caller that nothing before this point can be cancelled any more.
 */
export async function beginSwitch(input: {
  installer: HostAppsInstallInput;
  transaction: ReturnType<typeof residentInstallTransaction>;
  paths: HostAppsPaths;
  platform: NodeJS.Platform;
  targetRoot: string;
  libraryRoot: string;
  profile: HostAppsProfile;
  retiredLinks: readonly string[];
}): Promise<void> {
  const { installer, paths } = input;
  installer.signal?.throwIfAborted();
  const refuseHeld = async (): Promise<void> => {
    if (installer.expectedAuthority && (await readNodeSurfaceHold(paths.stateRoot)))
      throw new NodeUpdateRefusal('held-before-switch');
  };
  await refuseHeld();
  await input.transaction.begin(trackedPaths(input));
  await refuseHeld();
  installer.signal?.throwIfAborted();
  input.transaction.beginSwitch();
  installer.onSwitch?.();
  const archivedOperations = await quarantineLegacyPm2RuntimeOperations(
    input.paths.stateRoot,
  );
  if (archivedOperations.quarantined.length > 0) {
    input.transaction.onRollback(() =>
      restoreQuarantinedLegacyPm2Operations(archivedOperations.quarantined),
    );
    console.error(
      `→ runtime operations: archived ${archivedOperations.quarantined.length} settled legacy pm2 operation record(s) to ${archivedOperations.archiveRoot}`,
    );
  }
}

/**
 * Points the node at the new generation: the profile, `current`, the `apps` entry and one
 * entry per node command, then removes the links of commands this generation retired.
 */
export async function switchSurface(input: {
  paths: HostAppsPaths;
  libraryRoot: string;
  versionRoot: string;
  executable: string;
  profile: HostAppsProfile;
  retiredLinks: readonly string[];
}): Promise<void> {
  const { paths, libraryRoot, versionRoot } = input;
  await writeInstalledJson(paths.profileFile, input.profile);
  await atomicSymlink(paths.profileFile, path.join(versionRoot, 'profile.json'));
  await atomicSymlink(versionRoot, path.join(libraryRoot, 'current'));
  await atomicSymlink(input.executable, paths.executable);
  for (const [key, entry] of Object.entries(NODE_COMMANDS)) {
    const target = paths.nodeReleaseExecutables[key];
    if (!target) throw new Error(`installed command has no path: ${entry.command}`);
    await atomicSymlink(path.join(versionRoot, entry.command), target);
  }
  for (const retired of input.retiredLinks) await unlink(retired);
}
