import { chmod, chown, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { devkitVersion } from '../../../../src/devkit-version.ts';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { lstatOrNull, readTextOrNull } from '../../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../../src/json-text.ts';
import { isVirtualPackageRoot } from '../../../../src/package-root.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { syncDirectory } from '../../../../src/sync-directory.ts';
import type { NodeRouteLoggingOwnership } from '../../contract/route-logging.ts';
import { NODE_DEV_STANDS_READ } from '../../node/dev-stands/contract.ts';
import { renameRouteLogOwner } from '../../node/logs/log-generation-rename.ts';
import { observationProfileSections } from '../../node/observation/install-declaration.ts';
import { NODE_TRAFFIC_SWITCH_READ } from '../../traffic-switch/node-report.ts';
import {
  assignNodeIdentity,
  type NodeIdentity,
  readNodeIdentity,
  renameNodeIdentity,
} from '../node-identity.ts';
import { HOST_APPS_PRESENTATION_ASSET_READ } from '../presentation-contract.ts';
import {
  explainUnreadableHostAppsProfile,
  type HostAppsProfile,
  HostAppsProfileSchema,
} from '../profile.ts';
import type { HostAppsInstallInput, HostAppsPaths } from './contract.ts';

const PackageSchema = z.object({ version: ReleaseVersionSchema });

/** The version of the package being installed, from its manifest; the compiled program has its own inside. */
export async function readPackageVersion(packageRoot: string): Promise<string> {
  if (isVirtualPackageRoot(packageRoot)) return devkitVersion();
  return PackageSchema.parse(
    JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')),
  ).version;
}

/**
 * Creates the state root and its parent with the owner and modes this node serves from.
 *
 * Root-owned nodes expose immutable bindings and group-scoped observer sockets below this
 * namespace. Traversal does not grant listing, writing, or access to private catalogs (0640)
 * and owner-only subdirectories (0750).
 */
export async function ensureHostAppsStateRoot(
  appsStateRoot: string,
  owner: { uid: number; gid: number },
): Promise<string> {
  const engineStateRoot = path.dirname(appsStateRoot);
  await mkdirExactMode(engineStateRoot, { mode: 0o755, recursive: true });
  await chmod(engineStateRoot, 0o755);
  const mode = process.platform === 'linux' && owner.uid === 0 ? 0o751 : 0o750;
  await mkdirExactMode(appsStateRoot, { mode, recursive: true });
  await chmod(appsStateRoot, mode);
  await chown(engineStateRoot, owner.uid, owner.gid);
  await chown(appsStateRoot, owner.uid, owner.gid);
  await syncDirectory(appsStateRoot);
  await syncDirectory(engineStateRoot);
  return appsStateRoot;
}

/** The section an earlier suite read for the removed `node-worker-caller` capability. */
const REMOVED_NODE_WORKER_CALLER_SECTION = 'nodeWorkerCaller';

/**
 * Writes a one-time `0600` backup next to the profile file, refusing symlinks or non-regular
 * entries fail-closed and never replacing an existing regular backup.
 */
async function writeOneTimeProfileBackup(
  backupFile: string,
  contents: string,
): Promise<void> {
  const existing = await lstatOrNull(backupFile);
  if (existing !== null) {
    if (!existing.isFile()) {
      throw new Error(
        `host-apps-profile-backup-unwritable: ${backupFile} is not a regular file`,
      );
    }
    return;
  }
  await writeFileAtomic(backupFile, contents, {
    mode: 0o600,
    replace: false,
    durability: 'directory',
  });
}

/**
 * The install drops the removed `nodeWorkerCaller` section once, says so, and keeps the profile it
 * found beside the new one, once. The section only granted a capability that no longer exists, so
 * nothing the operator relied on is lost; a reader of the profile refuses the section by name.
 */
async function dropRemovedNodeWorkerCaller(
  profileFile: string,
  found: string,
  current: unknown,
): Promise<unknown> {
  const document = z.record(z.string(), z.unknown()).safeParse(current);
  if (
    !document.success ||
    !Object.hasOwn(document.data, REMOVED_NODE_WORKER_CALLER_SECTION)
  )
    return current;
  const { [REMOVED_NODE_WORKER_CALLER_SECTION]: _dropped, ...rest } = document.data;
  const copy = `${profileFile}.node-worker-caller`;
  await writeOneTimeProfileBackup(copy, found);
  console.error(
    `→ node profile: section "${REMOVED_NODE_WORKER_CALLER_SECTION}" dropped (the node-worker-caller capability was removed in 0.239.1)`,
  );
  return rest;
}

/**
 * The profile an earlier install left, or `undefined` when there is none.
 *
 * A profile that exists and does not parse is refused, not treated as absent. Read as absent,
 * it made the installer believe the machine had none, so it rebuilt the document from the
 * flags of one command and deleted every operator section: data loss reached by the other
 * door, from one unknown field written by a newer writer. The install stops and names the file
 * and the reason, which is recoverable; a deleted socket declaration is not.
 */
async function readInstalledProfile(
  profileFile: string,
): Promise<HostAppsProfile | undefined> {
  const text = await readTextOrNull(profileFile);
  if (text === null) return undefined;
  const current = await dropRemovedNodeWorkerCaller(
    profileFile,
    text,
    parseJsonOrNull(text),
  );
  const parsed = HostAppsProfileSchema.safeParse(current);
  if (parsed.success) return parsed.data;
  throw new Error(explainUnreadableHostAppsProfile(profileFile, parsed.error));
}

/**
 * A declared rename happens before the identity is read as final.
 *
 * Without it the install refuses (the profile named a node this machine is not) and a renamed
 * production node could not receive any release at all. The consent is the operator's own
 * `renameNodeFrom` in the root-owned profile, and it is checked against the identity on disk
 * rather than trusted: a node answering to neither name is refused with both.
 */
async function applyDeclaredRename(input: {
  stateRoot: string;
  declaredNodeId: string | undefined;
  renameFrom: string | undefined;
  version: string;
  now: (() => Date) | undefined;
}): Promise<void> {
  const { declaredNodeId, renameFrom } = input;
  if (!renameFrom || !declaredNodeId || renameFrom === declaredNodeId) return;
  const renamed = await renameNodeIdentity({
    stateRoot: input.stateRoot,
    to: declaredNodeId,
    from: renameFrom,
    version: input.version,
    ...(input.now ? { now: input.now } : {}),
  });
  if (renamed.status === 'unexpected-name') {
    throw new Error(
      `host-apps-node-rename-unexpected: profile leaves ${renamed.expected}, node answers to ${renamed.identity.nodeId}`,
    );
  }
  if (renamed.status === 'renamed') {
    console.error(
      `→ node identity renamed ${renamed.from} -> ${renamed.identity.nodeId}; records filed under the old name are not moved by this step`,
    );
  }
}

export interface PlannedRouteLogRename {
  readonly from: string;
  readonly to: string;
  readonly ownership: NodeRouteLoggingOwnership;
}

/**
 * Validates that a declared `renameNodeFrom` may also carry `routes.logging.nodeId` and its ledger
 * entries to `declaredNodeId`, including a catch-up run on a node whose `node-identity.json` was
 * already renamed (`previousNodeIds` contains `renameFrom`). Runs before `renameNodeIdentity` so a
 * ledger divergence refuses without mutating the node identity.
 */
async function planRouteLogRename(input: {
  stateRoot: string;
  declaredNodeId: string | undefined;
  renameFrom: string | undefined;
  logging: NodeRouteLoggingOwnership | undefined;
  now: (() => Date) | undefined;
}): Promise<PlannedRouteLogRename | null> {
  const { stateRoot, declaredNodeId, renameFrom, logging, now } = input;
  if (!renameFrom || !declaredNodeId || renameFrom === declaredNodeId || !logging) {
    return null;
  }
  const current = await readNodeIdentity(stateRoot);
  if (current.status === 'corrupt') {
    throw new Error(`host-apps-node-identity-corrupt: ${current.identityFile}`);
  }
  if (current.status === 'not-installed') {
    throw new Error(
      `host-apps-route-log-rename-unexpected: profile leaves ${renameFrom}, but no node identity is assigned yet`,
    );
  }
  if (
    current.identity.nodeId !== renameFrom &&
    current.identity.nodeId !== declaredNodeId
  ) {
    throw new Error(
      `host-apps-node-rename-unexpected: profile leaves ${renameFrom}, node answers to ${current.identity.nodeId}`,
    );
  }
  if (logging.nodeId === declaredNodeId) {
    return null;
  }
  if (
    current.identity.nodeId === declaredNodeId &&
    !current.identity.previousNodeIds.includes(renameFrom)
  ) {
    throw new Error(
      `host-apps-route-log-rename-unexpected: ${renameFrom} is not in node identity lineage of ${declaredNodeId}`,
    );
  }
  if (logging.nodeId !== renameFrom) {
    throw new Error(
      `host-apps-route-log-rename-unexpected: routes.logging.nodeId is ${logging.nodeId}, expected ${renameFrom} or ${declaredNodeId}`,
    );
  }
  await renameRouteLogOwner({
    stateRoot,
    from: renameFrom,
    to: declaredNodeId,
    ownership: logging,
    dryRun: true,
    ...(now ? { now } : {}),
  });
  return { from: renameFrom, to: declaredNodeId, ownership: logging };
}

/**
 * The profile document of this install: what the operator wrote stays written.
 *
 * The profile has two authors. The installer owns identity and layout; the operator owns node
 * policy: which sockets this machine offers, what an ephemeral run may consume, which part of
 * the nginx tree is ours. Rebuilt from the inputs of one command, every operator section the
 * command had no flag for was silently deleted, and a managed application that declared a
 * socket capability was then refused fail-closed with `node-socket-capability-unavailable`,
 * which reads as "the operator never declared this", so the operator declared it again and the
 * next upgrade deleted it again. The installed profile is therefore the base and the installer
 * overwrites only what it owns. It is a spread on purpose: a section added to the schema is
 * carried forward by construction.
 */
function assembleProfile(input: {
  installer: HostAppsInstallInput;
  preserved: HostAppsProfile | undefined;
  identity: NodeIdentity;
  platform: NodeJS.Platform;
  stateRoot: string;
  renameLoggingTo?: string;
}): HostAppsProfile {
  const { installer, preserved, platform } = input;
  if (installer.routes && installer.exposureAddresses) {
    throw new Error('host-apps-installer-route-input-conflict');
  }
  const baseRoutes = installer.routes
    ? installer.routes
    : installer.exposureAddresses
      ? {
          ...preserved?.routes,
          exposureAddresses: installer.exposureAddresses,
        }
      : preserved?.routes;
  const requestedRoutes =
    input.renameLoggingTo !== undefined && baseRoutes?.logging
      ? {
          ...baseRoutes,
          logging: { ...baseRoutes.logging, nodeId: input.renameLoggingTo },
        }
      : installer.routes || installer.exposureAddresses
        ? baseRoutes
        : undefined;
  return HostAppsProfileSchema.parse({
    ...preserved,
    schema: 'host-apps-profile/v1',
    mode:
      installer.profileMode ??
      preserved?.mode ??
      (platform === 'darwin' ? 'launchd' : 'systemd'),
    ...(installer.portQuarantineMs === undefined
      ? {}
      : { portQuarantineMs: installer.portQuarantineMs }),
    ...(requestedRoutes ? { routes: requestedRoutes } : {}),
    nodeId: input.identity.nodeId,
    environment:
      installer.environment ??
      preserved?.environment ??
      (platform === 'darwin' ? 'development' : 'production'),
    ...(installer.runtimeOwnerService
      ? { runtimeOwnerService: installer.runtimeOwnerService }
      : {}),
    ...(installer.consumerUpdateIssuer
      ? { consumerUpdateIssuer: installer.consumerUpdateIssuer }
      : {}),
    ...(installer.observationService
      ? { observationService: installer.observationService }
      : {}),
    ...(installer.observation
      ? observationProfileSections(installer.observation, input.identity.nodeId)
      : {}),
    ...(installer.surfaceUpdateSource
      ? { surfaceUpdateSource: installer.surfaceUpdateSource }
      : {}),
    stateRoot: input.stateRoot,
  });
}

/**
 * The capabilities this node announces, from what its profile declares.
 *
 * Each is named because the node declares the service, not because of the platform it runs on.
 * A capability nothing can serve is a promise the caller finds out about only after asking, so
 * a Linux node that declares no observation service does not claim the capability either, and
 * `worktree-observation` is announced only for a node that declares a root to observe: a
 * consumer asks about it before deciding whether to fall back to its own polling.
 */
function nodeCapabilityIds(
  profile: HostAppsProfile,
  residentReadInstalled: boolean,
): string[] {
  return [
    'release-log-follow',
    ...(profile.observationService ? ['declared-node-observation'] : []),
    ...(residentReadInstalled
      ? [
          'resident-node-read',
          HOST_APPS_PRESENTATION_ASSET_READ,
          NODE_DEV_STANDS_READ,
          NODE_TRAFFIC_SWITCH_READ,
          'node-release-live-log-read',
        ]
      : []),
    ...(profile.runtimeOwnerService ? ['declared-runtime-owner'] : []),
    ...(profile.consumerUpdateIssuer ? ['declared-consumer-update-authority'] : []),
    'host-apps-catalog',
    'node-release-observation',
    profile.mode,
    ...((profile.observableWorktreeRoots ?? []).length > 0
      ? ['worktree-observation']
      : []),
  ];
}

/** What the install knows about this node once its profile and identity are settled. */
interface InstalledProfile {
  profile: HostAppsProfile;
  identity: NodeIdentity;
  /**
   * One answer about the resident reader, not two: the capability and the plane manifest's
   * `residentRead` block are the same decision. A Mac node runs the reader exactly when its
   * profile declares a service that needs one.
   */
  residentReadInstalled: boolean;
  capabilityIds: string[];
  routeLogRename: PlannedRouteLogRename | null;
}

/**
 * Settles the node's profile, identity and capabilities.
 *
 * The identity is assigned before anything else is written and never derived from the
 * hostname: a machine that gets renamed must not become a different node while the resources
 * it owns still name the old one. A machine installed before this contract already carries an
 * id in its profile; adopting it is the migration, so the node keeps the name every catalog
 * row and receipt on it already uses and nothing is restarted.
 */
export async function resolveInstalledProfile(input: {
  installer: HostAppsInstallInput;
  platform: NodeJS.Platform;
  paths: HostAppsPaths;
  version: string;
}): Promise<InstalledProfile> {
  const { installer, platform, paths, version } = input;
  const preserved = await readInstalledProfile(paths.profileFile);
  const declaredNodeId = installer.nodeId ?? preserved?.nodeId;
  const routeLogRename = await planRouteLogRename({
    stateRoot: paths.stateRoot,
    declaredNodeId,
    renameFrom: preserved?.renameNodeFrom,
    logging: installer.routes?.logging ?? preserved?.routes?.logging,
    now: installer.now,
  });
  await applyDeclaredRename({
    stateRoot: paths.stateRoot,
    declaredNodeId,
    renameFrom: preserved?.renameNodeFrom,
    version,
    now: installer.now,
  });
  const identity = await assignNodeIdentity({
    stateRoot: paths.stateRoot,
    ...(declaredNodeId ? { requestedNodeId: declaredNodeId } : {}),
    version,
    ...(installer.now ? { now: installer.now } : {}),
  });
  const profile = assembleProfile({
    installer,
    preserved,
    identity,
    platform,
    stateRoot: paths.stateRoot,
    ...(routeLogRename ? { renameLoggingTo: routeLogRename.to } : {}),
  });
  if (platform === 'darwin' && profile.mode !== 'launchd') {
    throw new Error('macOS apps installation supports only launchd profile');
  }
  if (platform !== 'darwin' && profile.mode !== 'systemd') {
    throw new Error('Linux apps installation supports only systemd profile');
  }
  const residentReadInstalled =
    platform !== 'darwin' ||
    Boolean(profile.runtimeOwnerService || profile.consumerUpdateIssuer);
  return {
    profile,
    identity,
    residentReadInstalled,
    capabilityIds: nodeCapabilityIds(profile, residentReadInstalled),
    routeLogRename,
  };
}
