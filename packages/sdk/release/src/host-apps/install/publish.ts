import { rm } from 'node:fs/promises';
import type { ServiceDeclaration } from '@stitchwire/client/contracts';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { underNodeRoot } from '../../../../src/node-target-root.ts';
import { publishConsumerUpdateAuthorityDeclaration } from '../../consumer-update/authority-declaration.ts';
import {
  consumerUpdateAuthorityDeclarationFileIn,
  consumerUpdateAuthorityDescriptorFileIn,
} from '../../consumer-update/authority-descriptor.ts';
import { publishInstalledConsumerUpdateController } from '../../consumer-update/controller-install.ts';
import {
  nodeObservationDeclaration,
  nodeObservationDeclarationFileIn,
  registerNodeObservationDeclaration,
} from '../../node/observation/declaration.ts';
import {
  NODE_OBSERVATION_DESCRIPTOR,
  nodeObservationDescriptorFileIn,
} from '../../node/observation/descriptor.ts';
import { publishNodeServiceDeclaration } from '../../node/service/declare.ts';
import { publishNodeSurface } from '../../node/update/surface.ts';
import {
  runtimeOwnerDeclaration,
  runtimeOwnerDeclarationFileIn,
} from '../../runtime/owner/owner-declaration.ts';
import {
  RUNTIME_OWNER_DESCRIPTOR,
  runtimeOwnerDescriptorFileIn,
} from '../../runtime/owner/owner-descriptor.ts';
import type { NodeCapabilityRecord } from '../node-identity.ts';
import { publishNodeCapabilities } from '../node-identity.ts';
import type { HostAppsProfile } from '../profile.ts';
import type {
  HostAppsPaths,
  PublishedServiceDeclaration,
  PublishedServiceDescriptor,
} from './contract.ts';
import { writeInstalledJson } from './installed-files.ts';

/**
 * Remove what an earlier version left behind for a service this profile does not declare, and
 * answer `null` the way "no declaration" has always been answered.
 *
 * Without the removal the condition would only govern new installs: a node that once declared
 * a service, or one that received the descriptor from a version that published it
 * unconditionally, would keep half a service forever and the upgrade that was supposed to fix
 * it would change nothing it can see.
 */
async function withdrawServiceFiles(paths: readonly string[]): Promise<null> {
  await Promise.all(paths.map((file) => rm(file, { force: true })));
  return null;
}

/** What differs between the two services that publish a descriptor and a declaration the same way. */
interface DeclaredServiceKind<Declared extends { nodeConfigFile: string }> {
  descriptor: { service: string };
  declaration(input: {
    nodeId: string;
    declared: Declared;
    descriptorPath: string;
    socketPath: string;
  }): ServiceDeclaration;
  register(input: {
    nodeConfigFile: string;
    declarationPath: string;
    onRollback: (action: () => Promise<void>) => void;
  }): Promise<{ status: 'listed' | 'already-listed' }>;
}

const OBSERVATION_SERVICE: DeclaredServiceKind<
  NonNullable<HostAppsProfile['observationService']>
> = {
  descriptor: NODE_OBSERVATION_DESCRIPTOR,
  declaration: ({ nodeId, declared, descriptorPath, socketPath }) =>
    nodeObservationDeclaration({
      descriptorPath,
      socketPath,
      nodeId,
      callers: declared.callers,
    }),
  register: registerNodeObservationDeclaration,
};

const RUNTIME_OWNER_SERVICE: DeclaredServiceKind<
  NonNullable<HostAppsProfile['runtimeOwnerService']>
> = {
  descriptor: RUNTIME_OWNER_DESCRIPTOR,
  declaration: ({ declared, descriptorPath, socketPath }) =>
    runtimeOwnerDeclaration({ descriptorPath, socketPath, callers: declared.callers }),
  register: registerNodeObservationDeclaration,
};

/**
 * Write the node's service declaration and list it in the node's wire configuration.
 *
 * Loud on failure rather than skipped: the profile named the configuration file, so an
 * unreadable one is a node that asked for a declaration and did not get one, and an install
 * that reported success on that would be the silent `ok` this project refuses everywhere else.
 * Writing the file and leaving it unlisted is worse than either, because the file reads as
 * present on the node while nothing ever loads it.
 *
 * The descriptor is published before the declaration is listed, because the wire agent refuses
 * a binding whose descriptor names another service: a declaration listed before its descriptor
 * exists is a refusal on the node's next reload. A host-shaped target root re-roots the
 * configuration file the profile names.
 */
async function publishDeclaredService<Declared extends { nodeConfigFile: string }>(
  kind: DeclaredServiceKind<Declared>,
  input: {
    nodeId: string;
    declared: Declared;
    descriptorPath: string;
    declarationPath: string;
    socketPath: string;
    targetRoot: string;
    onRollback: (action: () => Promise<void>) => void;
  },
): Promise<PublishedServiceDeclaration> {
  const nodeConfigFile = underNodeRoot(input.targetRoot, input.declared.nodeConfigFile);
  const published = await publishNodeServiceDeclaration({
    descriptor: kind.descriptor,
    descriptorPath: input.descriptorPath,
    declaration: kind.declaration(input),
    declarationPath: input.declarationPath,
    register: (declarationPath) =>
      kind.register({ nodeConfigFile, declarationPath, onRollback: input.onRollback }),
    writeJson: writeInstalledJson,
  });
  return { ...published, nodeConfigFile };
}

/** How a published descriptor is reported in the receipt: its service, path and the digest of its document. */
function descriptorReceipt(
  descriptor: { service: string },
  descriptorPath: string,
): PublishedServiceDescriptor {
  return {
    service: descriptor.service,
    path: descriptorPath,
    sha256: sha256Hex(`${JSON.stringify(descriptor, null, 2)}\n`),
  };
}

/** Everything the install published for other processes to find. */
export interface PublishedNodeDocuments {
  capabilities: NodeCapabilityRecord;
  observationDeclaration: PublishedServiceDeclaration | null;
  observationDescriptor: PublishedServiceDescriptor;
  runtimeOwnerDeclaration: PublishedServiceDeclaration | null;
  runtimeOwnerDescriptor: PublishedServiceDescriptor;
  consumerUpdateAuthorityDeclaration: Awaited<
    ReturnType<typeof publishConsumerUpdateAuthorityDeclaration>
  > | null;
  consumerUpdateController: Awaited<
    ReturnType<typeof publishInstalledConsumerUpdateController>
  >;
}

/**
 * Publishes the node's capabilities and surface, then each declared service.
 *
 * The surface is published with the identity, so a node always states what it promises the
 * projects it runs, and it is read back before every release. A service is two files or it is
 * none: `<name>.descriptor.json` says what the service is and `<name>.json` binds it to a
 * socket, and a node with only the first advertises a service nothing can reach. A service the
 * profile does not declare therefore leaves nothing behind, including a descriptor an earlier
 * version wrote.
 */
export async function publishNodeDocuments(input: {
  paths: HostAppsPaths;
  profile: HostAppsProfile;
  nodeId: string;
  capabilityIds: readonly string[];
  targetRoot: string;
  version: string;
  onRollback: (action: () => Promise<void>) => void;
}): Promise<PublishedNodeDocuments> {
  const { paths, profile, targetRoot } = input;
  const capabilities = await publishNodeCapabilities({
    stateRoot: paths.stateRoot,
    nodeId: input.nodeId,
    capabilities: input.capabilityIds,
  });
  await publishNodeSurface(paths.stateRoot);
  const observationDescriptorPath = nodeObservationDescriptorFileIn(paths.serviceRoot);
  const observationDeclarationPath = nodeObservationDeclarationFileIn(paths.serviceRoot);
  const observationDeclaration = profile.observationService
    ? await publishDeclaredService(OBSERVATION_SERVICE, {
        nodeId: input.nodeId,
        declared: profile.observationService,
        descriptorPath: observationDescriptorPath,
        declarationPath: observationDeclarationPath,
        socketPath: paths.nodeObservationSocket,
        targetRoot,
        onRollback: input.onRollback,
      })
    : await withdrawServiceFiles([observationDescriptorPath, observationDeclarationPath]);
  const runtimeOwnerDescriptorPath = runtimeOwnerDescriptorFileIn(paths.serviceRoot);
  const runtimeOwnerDeclarationPath = runtimeOwnerDeclarationFileIn(paths.serviceRoot);
  const ownerDeclaration = profile.runtimeOwnerService
    ? await publishDeclaredService(RUNTIME_OWNER_SERVICE, {
        nodeId: input.nodeId,
        declared: profile.runtimeOwnerService,
        descriptorPath: runtimeOwnerDescriptorPath,
        declarationPath: runtimeOwnerDeclarationPath,
        socketPath: paths.runtimeOwnerSocket,
        targetRoot,
        onRollback: input.onRollback,
      })
    : await withdrawServiceFiles([
        runtimeOwnerDescriptorPath,
        runtimeOwnerDeclarationPath,
      ]);
  const consumerUpdateAuthorityDeclaration = profile.consumerUpdateIssuer
    ? await publishConsumerUpdateAuthorityDeclaration({
        profile: profile.consumerUpdateIssuer,
        serviceRoot: paths.serviceRoot,
        socketPath: paths.consumerUpdateAuthoritySocket,
        targetRoot,
        writeJson: writeInstalledJson,
        onRollback: input.onRollback,
      })
    : await withdrawServiceFiles([
        consumerUpdateAuthorityDescriptorFileIn(paths.serviceRoot),
        consumerUpdateAuthorityDeclarationFileIn(paths.serviceRoot),
      ]);
  const consumerUpdateController = await publishInstalledConsumerUpdateController({
    paths,
    version: input.version,
  });
  return {
    capabilities,
    observationDeclaration,
    observationDescriptor: descriptorReceipt(
      NODE_OBSERVATION_DESCRIPTOR,
      observationDescriptorPath,
    ),
    runtimeOwnerDeclaration: ownerDeclaration,
    runtimeOwnerDescriptor: descriptorReceipt(
      RUNTIME_OWNER_DESCRIPTOR,
      runtimeOwnerDescriptorPath,
    ),
    consumerUpdateAuthorityDeclaration,
    consumerUpdateController,
  };
}
