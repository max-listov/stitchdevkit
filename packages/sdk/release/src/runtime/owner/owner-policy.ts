import { MAX_NODE_LOG_FOLLOWS } from '../../log-follow/policy.ts';
import { RESIDENT_WIRE_SOCKET_DIR } from '../../node/resident/socket-paths.ts';

export const RUNTIME_OWNER_SERVICE = 'stitchdevkit.runtime-owner';
/**
 * The revision of the service's own surface, bumped when an operation it already serves
 * changes what it accepts or answers.
 *
 * `4` adds the job operations under `/jobs/`. The ingress pins it as a literal, so a
 * client and a node that disagree find out at the door rather than at the operation
 * — which is the whole reason the number is here and not derived. That door refuses every
 * operation of the other revision, so a new operation beside the served ones does not bump
 * it: a node without the operation refuses it alone, as one its descriptor does not
 * declare (`400`, `operation is not declared`), which a client tells apart from a caller
 * the node does not grant (`403`).
 */
export const RUNTIME_OWNER_REVISION = '4';
export const RUNTIME_OWNER_INGRESS_PATH = '/v1/runtime-owner';
export const RUNTIME_OWNER_SOCKET = `${RESIDENT_WIRE_SOCKET_DIR}/runtime-owner.sock`;
export const RUNTIME_OWNER_MAX_REQUEST_BYTES = 524_288;
/** What the listener reads before it hands the bytes to the door: a transport bound, not the envelope's. */
export const RUNTIME_OWNER_MAX_INGRESS_BYTES = 1_048_576;
export const RUNTIME_OWNER_MAX_RESPONSE_BYTES = 1_048_576;
/** The log subscriptions a node holds at most, and eight slots beside them for every other call. */
export const RUNTIME_OWNER_MAX_INFLIGHT = 8 + MAX_NODE_LOG_FOLLOWS;
export const RUNTIME_OWNER_TIMEOUT_MS = 30_000;
export const RUNTIME_OWNER_SOCKET_ENV = 'DEVKIT_RUNTIME_OWNER_SOCKET';
export const RESIDENT_READ_SOCKET_ENV = 'DEVKIT_RESIDENT_READ_SOCKET';
