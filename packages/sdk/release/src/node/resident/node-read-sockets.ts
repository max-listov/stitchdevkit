import path from 'node:path';
import { CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT } from '../../consumer-update/authority-policy.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import {
  RESIDENT_READ_SOCKET_ENV,
  RUNTIME_OWNER_SOCKET_ENV,
} from '../../runtime/owner/owner-policy.ts';
import { NODE_OBSERVATION_SOCKET_ENV } from '../observation/policy.ts';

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
  // An explicit socket set must also work in a process with no ambient node.
  let installed: ReturnType<typeof hostAppsPlatformPaths> | undefined;
  function defaults() {
    installed ??= hostAppsPlatformPaths({});
    return installed;
  }
  const socketPath =
    input.socketPath ??
    Bun.env[RESIDENT_READ_SOCKET_ENV] ??
    defaults().residentReadSocket;
  const httpSocketPath =
    input.httpSocketPath ??
    (input.socketPath
      ? `${input.socketPath}.http`
      : (Bun.env[NODE_OBSERVATION_SOCKET_ENV] ?? defaults().nodeObservationSocket));
  const runtimeOwnerSocketPath =
    input.runtimeOwnerSocketPath ??
    (input.httpSocketPath || input.socketPath
      ? `${httpSocketPath}.runtime-owner`
      : (Bun.env[RUNTIME_OWNER_SOCKET_ENV] ?? defaults().runtimeOwnerSocket));
  const consumerUpdateAuthoritySocketPath =
    input.consumerUpdateAuthoritySocketPath ??
    (input.httpSocketPath || input.socketPath
      ? path.join(path.dirname(httpSocketPath), 'consumer-update.sock')
      : (Bun.env[CONSUMER_UPDATE_AUTHORITY_SOCKET_ENVIRONMENT] ??
        defaults().consumerUpdateAuthoritySocket));
  return {
    socketPath,
    httpSocketPath,
    runtimeOwnerSocketPath,
    consumerUpdateAuthoritySocketPath,
  };
}
