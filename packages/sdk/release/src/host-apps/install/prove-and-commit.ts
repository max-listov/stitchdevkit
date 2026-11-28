import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { NODE_COMMANDS } from '../../node/commands/commands.ts';
import type { residentInstallTransaction } from '../../node/resident/install-transaction.ts';
import { proveNodeUpdateAuthority } from '../../node/update/authority.ts';
import { NodeUpdateCandidateProofFailed } from '../../node/update/install-terminal.ts';
import { CURRENT_NODE_SURFACE } from '../../node/update/surface.ts';
import { verifyInstalledNodeSurface } from '../../node/update/verification.ts';
import {
  describeReclaimedNodeSurfaces,
  type ReclaimedNodeSurface,
  reclaimNodeSurfaces,
} from '../generations.ts';
import type { NodeIdentity } from '../node-identity.ts';
import {
  describeOriginBehindInstalled,
  describeOriginBindingLine,
  originBehindInstalledVersion,
} from '../origin-binding.ts';
import type { HostAppsProfile } from '../profile.ts';
import type {
  HostAppsInstallInput,
  HostAppsInstallReceipt,
  HostAppsPaths,
  ResidentReadActivation,
  SurfaceBinary,
} from './contract.ts';
import type { NodePlane } from './node-plane.ts';
import type { PublishedNodeDocuments } from './publish.ts';

/**
 * Proves the candidate before the install commits: the update authority the caller expects,
 * and the installed node surface when the install activated a reader or a caller supplied a
 * verifier. Any failure is `NodeUpdateCandidateProofFailed`, which the update flow reports as
 * a candidate that did not prove itself rather than as an installer crash.
 */
export async function proveCandidate(input: {
  installer: HostAppsInstallInput;
  paths: HostAppsPaths;
  platform: NodeJS.Platform;
  targetRoot: string;
  version: string;
  activatesReader: boolean;
  residentPid: number | null;
}): Promise<void> {
  const { installer, paths, platform, targetRoot } = input;
  try {
    if (installer.expectedAuthority) {
      await proveNodeUpdateAuthority({
        authority: installer.expectedAuthority,
        platform,
        targetRoot,
        ...(installer.homeDirectory ? { homeDirectory: installer.homeDirectory } : {}),
      });
    }
    if (
      input.activatesReader ||
      installer.expectedAuthority ||
      installer.verifyCandidate
    ) {
      await (installer.verifyCandidate ?? verifyInstalledNodeSurface)({
        paths,
        targetRoot,
        version: input.version,
        ...(installer.homeDirectory ? { homeDirectory: installer.homeDirectory } : {}),
        ...(input.residentPid === null ? {} : { residentPid: input.residentPid }),
        ...(installer.verifyResident ? { verifyResident: installer.verifyResident } : {}),
      });
    }
  } catch (error) {
    throw new NodeUpdateCandidateProofFailed(error);
  }
}

/**
 * Commits the transaction, then gives back old generations.
 *
 * Reclaiming comes after the commit, never before: a reclaim that ran first would spend the
 * node's rollback to make room for an install that may still fail. What was reclaimed is named
 * on stderr and in the receipt, because a silent removal is no better than a silent
 * accumulation.
 */
export async function commitAndReclaim(input: {
  transaction: ReturnType<typeof residentInstallTransaction>;
  libraryRoot: string;
  profile: HostAppsProfile;
}): Promise<ReclaimedNodeSurface[]> {
  input.transaction.commit();
  const reclaimed = await reclaimNodeSurfaces({
    libraryRoot: input.libraryRoot,
    ...(input.profile.retainedNodeSurfaces === undefined
      ? {}
      : { retain: input.profile.retainedNodeSurfaces }),
  });
  const notice = describeReclaimedNodeSurfaces(reclaimed);
  if (notice) console.error(notice);
  return reclaimed;
}

/**
 * The receipt of the install: the binary that was installed, every command by the name it has
 * on disk, and everything the stages reported.
 *
 * It states a machine that runs a version its bound origin does not know as a notice, never a
 * refusal: installing from a clone at a tag is a legitimate path and the operator may have no
 * delivery to that machine at all.
 */
export async function buildReceipt(input: {
  paths: HostAppsPaths;
  surface: SurfaceBinary;
  libraryRoot: string;
  versionRoot: string;
  version: string;
  profile: HostAppsProfile;
  identity: NodeIdentity;
  documents: PublishedNodeDocuments;
  plane: NodePlane;
  bootUnit: string | null;
  updateTimer: string | null;
  updateScheduler: HostAppsInstallReceipt['updateScheduler'];
  readServiceUnit: string | null;
  residentReadActivation: ResidentReadActivation;
  reclaimedSurfaces: ReclaimedNodeSurface[];
}): Promise<HostAppsInstallReceipt> {
  const { paths, libraryRoot, documents, plane } = input;
  const physicalBinary = path.join(input.versionRoot, input.surface.binary);
  const physicalBytes = await readFile(physicalBinary);
  console.error(describeOriginBindingLine(plane.originBinding));
  const originBehindInstalled = originBehindInstalledVersion(
    plane.originBinding,
    input.version,
  );
  if (originBehindInstalled) {
    console.error(describeOriginBehindInstalled(originBehindInstalled));
  }
  return {
    schema: 'host-apps-install-receipt/v2',
    version: input.version,
    reclaimedSurfaces: input.reclaimedSurfaces,
    originBinding: plane.originBinding,
    originBehindInstalled,
    executable: paths.executable,
    binary: {
      path: physicalBinary,
      sha256: sha256Hex(physicalBytes),
      bytes: physicalBytes.byteLength,
      logicalCommands: input.surface.commands.length,
    },
    commands: {
      apps: paths.executable,
      'event-capture': path.join(libraryRoot, 'current', 'event-capture'),
      'node-read-service': path.join(libraryRoot, 'current', 'node-read-service'),
      ...Object.fromEntries(
        Object.entries(NODE_COMMANDS).map(([key, entry]) => [
          entry.command,
          paths.nodeReleaseExecutables[key] ?? '',
        ]),
      ),
    },
    profile: input.profile,
    identity: input.identity,
    capabilities: documents.capabilities,
    nodePlane: plane.nodePlane,
    engineFreshness: plane.engineFreshness,
    surface: CURRENT_NODE_SURFACE,
    stateRoot: paths.stateRoot,
    bootUnit: input.bootUnit,
    updateTimer: input.updateTimer,
    updateScheduler: input.updateScheduler,
    readServiceUnit: input.readServiceUnit,
    observationDeclaration: documents.observationDeclaration,
    observationDescriptor: documents.observationDescriptor,
    runtimeOwnerDeclaration: documents.runtimeOwnerDeclaration,
    consumerUpdateAuthorityDeclaration: documents.consumerUpdateAuthorityDeclaration,
    consumerUpdateController: documents.consumerUpdateController,
    runtimeOwnerDescriptor: documents.runtimeOwnerDescriptor,
    residentReadActivation: input.residentReadActivation,
  };
}
