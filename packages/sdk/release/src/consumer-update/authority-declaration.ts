import path from 'node:path';
import type { ServiceDeclaration } from '@stitchwire/client/contracts';
import { registerNodeObservationDeclaration } from '../node/observation/declaration.ts';
import { publishNodeServiceDeclaration } from '../node/service/declare.ts';
import { wireDeclarationFile } from '../node/service/wire-declaration.ts';
import { PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES } from '../system/unix-socket-path.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
  consumerUpdateAuthorityDeclarationFileIn,
  consumerUpdateAuthorityDescriptorFileIn,
} from './authority-descriptor.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
  CONSUMER_UPDATE_AUTHORITY_MAX_INFLIGHT,
  CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES,
  CONSUMER_UPDATE_AUTHORITY_MAX_RESPONSE_BYTES,
  CONSUMER_UPDATE_AUTHORITY_SERVICE,
  CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
} from './authority-policy.ts';
import type { ConsumerUpdateIssuerProfile } from './issuer-contract.ts';

export function consumerUpdateAuthorityDeclaration(input: {
  descriptorPath: string;
  socketPath: string;
  callers: readonly string[];
}): ServiceDeclaration {
  if (!path.isAbsolute(input.socketPath))
    throw new Error(
      'consumer-update-authority-socket-invalid: expected an absolute Unix socket path',
    );
  const socketBytes = Buffer.byteLength(input.socketPath);
  if (socketBytes > PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES)
    throw new Error(
      `consumer-update-authority-socket-too-long: ${socketBytes} UTF-8 bytes; maximum ${PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES}`,
    );
  return wireDeclarationFile({
    service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
    descriptorPath: input.descriptorPath,
    socketPath: input.socketPath,
    endpointPath: CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
    maxInflight: CONSUMER_UPDATE_AUTHORITY_MAX_INFLIGHT,
    limits: {
      requestBytes: CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES,
      responseBytes: CONSUMER_UPDATE_AUTHORITY_MAX_RESPONSE_BYTES,
      timeoutMs: CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
    },
    callers: input.callers.map((caller) => ({
      caller,
      scope: { kind: 'operation', operation: 'issue' },
    })),
  });
}

export async function publishConsumerUpdateAuthorityDeclaration(input: {
  profile: ConsumerUpdateIssuerProfile;
  serviceRoot: string;
  socketPath: string;
  targetRoot?: string;
  writeJson?: (target: string, value: unknown) => Promise<void>;
  onRollback?: (action: () => Promise<void>) => void;
}) {
  const targetRoot = path.resolve(input.targetRoot ?? '/');
  const descriptorPath = consumerUpdateAuthorityDescriptorFileIn(input.serviceRoot);
  const declarationPath = consumerUpdateAuthorityDeclarationFileIn(input.serviceRoot);
  const nodeConfigFile =
    targetRoot === '/'
      ? input.profile.wireNodeConfig
      : path.join(targetRoot, input.profile.wireNodeConfig.slice(1));
  const published = await publishNodeServiceDeclaration({
    descriptor: CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR,
    descriptorPath,
    declaration: consumerUpdateAuthorityDeclaration({
      descriptorPath,
      socketPath: input.socketPath,
      callers: input.profile.callers,
    }),
    declarationPath,
    register: (file) =>
      registerNodeObservationDeclaration({
        nodeConfigFile,
        declarationPath: file,
        ...(input.onRollback ? { onRollback: input.onRollback } : {}),
      }),
    ...(input.writeJson ? { writeJson: input.writeJson } : {}),
  });
  return { ...published, nodeConfigFile };
}
