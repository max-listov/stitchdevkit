import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { WireService } from '../../contract/wire-service-contract.ts';
import {
  PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES,
  SHORTER_STATE_ROOT_HINT,
} from '../../system/unix-socket-path.ts';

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
  const socket = path.join(input.stateRoot, 'runtime/wire', key, 's');
  // Darwin's sockaddr_un is the shorter supported pathname boundary, including its terminal NUL.
  if (Buffer.byteLength(socket) > PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES)
    throw new Error(
      `wire-service-socket-path-too-long: deployment state root leaves no Unix socket space (${Buffer.byteLength(socket)} bytes, at most ${PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES}); ${SHORTER_STATE_ROOT_HINT}`,
    );
  return socket;
}
