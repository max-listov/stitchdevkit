import { stat } from 'node:fs/promises';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { setDeploymentPortQuarantine } from '../../deployment/reservation-release.ts';
import { publishNodePlaneManifest } from '../../node/read/plane-manifest.ts';
import type { NodePlaneManifest } from '../../node/read/plane-manifest-schema.ts';
import {
  type NodeEngineFreshness,
  readNodeEngineFreshness,
} from '../../node/update/engine-freshness.ts';
import type { NodeIdentity } from '../node-identity.ts';
import {
  bindMachineToOrigin,
  describeOriginBinding,
  type OriginBinding,
} from '../origin-binding.ts';
import type { HostAppsProfile } from '../profile.ts';
import {
  declareInstalledNodeUnits,
  PUBLICATION_CANDIDATE_TEMPLATE,
} from '../unit-declaration.ts';
import type { HostAppsInstallInput, HostAppsPaths } from './contract.ts';

/** Where the machine looks for its origin binding, which a host-shaped root re-roots. */
function bindingLocation(input: {
  installer: HostAppsInstallInput;
  platform: NodeJS.Platform;
  targetRoot: string;
}) {
  return {
    platform: input.platform,
    ...(input.targetRoot === '/' ? {} : { targetRoot: input.targetRoot }),
    ...(input.installer.homeDirectory
      ? { homeDirectory: input.installer.homeDirectory }
      : {}),
  };
}

/**
 * The units this install placed, declared to the node so it knows whose they are.
 *
 * The publication observer's template is placed by its operator rather than by this install,
 * but it is this product's unit running this product's command, so when the file is on the
 * node the install says whose it is.
 */
async function declareNodeUnits(input: {
  profile: HostAppsProfile;
  paths: HostAppsPaths;
  platform: NodeJS.Platform;
  uid: number;
  bootUnit: string | null;
  updateTimer: string | null;
  readServiceUnit: string | null;
}): Promise<void> {
  const { paths, platform } = input;
  const template =
    platform !== 'darwin' && paths.bootUnit
      ? path.join(path.dirname(paths.bootUnit), PUBLICATION_CANDIDATE_TEMPLATE)
      : null;
  const templatePlaced =
    template !== null &&
    (await orNullWhenAbsent(() => stat(template)))?.isFile() === true;
  await declareInstalledNodeUnits({
    stateRoot: input.profile.stateRoot,
    environment: input.profile.environment,
    platform,
    uid: input.uid,
    bootUnit: input.bootUnit,
    updateUnit: platform === 'darwin' ? paths.updateUnit : null,
    updateTimer: input.updateTimer,
    readServiceUnit: input.readServiceUnit,
    publicationCandidateTemplate: templatePlaced ? template : null,
  });
}

/** Binds the machine to a signed origin when the install was asked to, and reports the binding either way: an unbound machine is a state. */
function bindOrigin(input: {
  installer: HostAppsInstallInput;
  platform: NodeJS.Platform;
  targetRoot: string;
  version: string;
}): Promise<OriginBinding> {
  const where = bindingLocation(input);
  return input.installer.originBinding
    ? bindMachineToOrigin({
        ...input.installer.originBinding,
        ...where,
        installedVersion: input.version,
      })
    : describeOriginBinding(where);
}

/** What the install published about the node as a whole. */
export interface NodePlane {
  originBinding: OriginBinding;
  nodePlane: { manifest: NodePlaneManifest; sha256: string };
  engineFreshness: NodeEngineFreshness;
}

/**
 * Declares the node's units, copies the declared port quarantine into the node's own registry
 * (the issuer reads it from there, not from a path the release engine has no business
 * knowing), binds the machine to its origin, and publishes the plane manifest.
 *
 * The manifest carries the names this node used to answer to, because a rename has readers: a
 * consumer can recognise the surviving band of a renamed machine only if the node says which
 * names were its own.
 */
export async function publishNodePlane(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  profile: HostAppsProfile;
  identity: NodeIdentity;
  platform: NodeJS.Platform;
  targetRoot: string;
  uid: number;
  version: string;
  libraryRoot: string;
  capabilityIds: readonly string[];
  residentReadInstalled: boolean;
  bootUnit: string | null;
  updateTimer: string | null;
  readServiceUnit: string | null;
}): Promise<NodePlane> {
  const { installer, paths, profile, platform, targetRoot } = input;
  await declareNodeUnits(input);
  if (profile.portQuarantineMs !== undefined) {
    await setDeploymentPortQuarantine({
      stateRoot: profile.stateRoot,
      quarantineMs: profile.portQuarantineMs,
      ...(installer.now ? { now: installer.now } : {}),
    });
  }
  const originBinding = await bindOrigin(input);
  const nodePlane = await publishNodePlaneManifest({
    stateRoot: paths.stateRoot,
    nodeId: input.identity.nodeId,
    previousNodeIds: input.identity.previousNodeIds,
    engineVersion: input.version,
    profile,
    capabilities: input.capabilityIds,
    residentRead: input.residentReadInstalled,
    sockets: {
      residentRead: paths.residentReadSocket,
      nodeObservation: paths.nodeObservationSocket,
      runtimeOwner: profile.runtimeOwnerService ? paths.runtimeOwnerSocket : null,
    },
    ...(installer.now ? { now: installer.now } : {}),
  });
  const engineFreshness = await readNodeEngineFreshness({
    platform,
    ...(targetRoot === '/' ? {} : { targetRoot }),
    ...(installer.homeDirectory ? { homeDirectory: installer.homeDirectory } : {}),
    libraryRoot: input.libraryRoot,
    ...(installer.now ? { now: installer.now() } : {}),
  });
  return { originBinding, nodePlane, engineFreshness };
}
