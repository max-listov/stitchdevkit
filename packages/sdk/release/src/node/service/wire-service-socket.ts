import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { WireService } from '../../contract/wire-service-contract.ts';
import {
  PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES,
  SHORTER_STATE_ROOT_HINT,
} from '../../system/unix-socket-path.ts';

/**
 * Where a deployment's release-bound service sockets live, one directory per binding. Nothing else on the
 * node writes there, so a binding whose socket lies under it is this deployment's own.
 */
export function wireServiceSocketRoot(stateRoot: string): string {
  return path.join(stateRoot, 'runtime/wire');
}

/** An immutable service binding has one private socket, independent of the current symlink. */
export function wireServiceSocketPath(input: {
  sha: string;
  stateRoot: string;
  process: string;
  service: WireService;
}): string {
  const key = canonicalDigest({
    sha: input.sha,
    stateRoot: input.stateRoot,
    process: input.process,
    service: input.service,
  }).slice(0, 24);
  const socket = path.join(wireServiceSocketRoot(input.stateRoot), key, 's');
  // Darwin's sockaddr_un is the shorter supported pathname boundary, including its terminal NUL.
  if (Buffer.byteLength(socket) > PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES)
    throw new Error(
      `wire-service-socket-path-too-long: deployment state root leaves no Unix socket space (${Buffer.byteLength(socket)} bytes, at most ${PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES}); ${SHORTER_STATE_ROOT_HINT}`,
    );
  return socket;
}
