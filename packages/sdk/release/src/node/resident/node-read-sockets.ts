import path from 'node:path';
import { CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT } from '../../consumer-update/authority-policy.ts';
import {
  hostAppsPlatformPaths,
  RESIDENT_NODE_READ_SOCKET,
} from '../../host-apps/paths.ts';
import {
  RESIDENT_READ_SOCKET_ENV,
  RUNTIME_OWNER_SOCKET,
  RUNTIME_OWNER_SOCKET_ENV,
} from '../../runtime/owner/owner-policy.ts';
import {
  NODE_OBSERVATION_SOCKET,
  NODE_OBSERVATION_SOCKET_ENV,
} from '../observation/policy.ts';

/**
 * Where each of the resident's four sockets lives.
 *
 * An explicit path wins; a service given only some of them derives the rest from the
 * one it was given, so a test that names one socket does not reach the node's own.
 */
export function residentSocketPaths(input: {
  socketPath?: string;
  httpSocketPath?: string;
  runtimeOwnerSocketPath?: string;
  consumerUpdateAuthoritySocketPath?: string;
}) {
  const socketPath =
    input.socketPath ?? Bun.env[RESIDENT_READ_SOCKET_ENV] ?? RESIDENT_NODE_READ_SOCKET;
  const httpSocketPath =
    input.httpSocketPath ??
    (input.socketPath
      ? `${input.socketPath}.http`
      : (Bun.env[NODE_OBSERVATION_SOCKET_ENV] ?? NODE_OBSERVATION_SOCKET));
  const runtimeOwnerSocketPath =
    input.runtimeOwnerSocketPath ??
    (input.httpSocketPath || input.socketPath
      ? `${httpSocketPath}.runtime-owner`
      : (Bun.env[RUNTIME_OWNER_SOCKET_ENV] ?? RUNTIME_OWNER_SOCKET));
  const consumerUpdateAuthoritySocketPath =
    input.consumerUpdateAuthoritySocketPath ??
    (input.httpSocketPath || input.socketPath
      ? path.join(path.dirname(httpSocketPath), 'consumer-update.sock')
      : (Bun.env[CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT] ??
        hostAppsPlatformPaths({}).consumerUpdateAuthoritySocket));
  return {
    socketPath,
    httpSocketPath,
    runtimeOwnerSocketPath,
    consumerUpdateAuthoritySocketPath,
  };
}
