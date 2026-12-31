import { MAX_NODE_LOG_FOLLOWS } from '../../log-follow/policy.ts';
import { RESIDENT_WIRE_SOCKET_DIR } from '../resident/socket-paths.ts';

/**
 * The name this node's observation service answers to on the wire.
 *
 * It has a dot in it because a service namespace is a prefix ending in one, and
 * a node is granted the prefix rather than the name: the flat
 * `devkit-node-observation` could not be covered by any namespace, so it existed
 * only as a binding the wire owner wrote into every node by hand. The prefix is
 * `stitchdevkit.` and not `devkit.` deliberately — the grant belongs to the node,
 * so the wider prefix would have let every other project of the family serve
 * under a namespace granted for this one.
 */
export const NODE_OBSERVATION_SERVICE = 'stitchdevkit.node-observation';
/**
 * The revision moves when the set of operations moves, and it has moved three
 * times.
 *
 * Revision 1 published four operations and left node-plane discovery, release
 * receipts and release logs answerable only through `node-surface-read`,
 * `node-release-receipt-read` and `node-release-log-read`. Revision 2 put those
 * three on the contract. Revision 3 adds the node's own inventory — ports,
 * routes, databases and publications — which was the rest of what a consumer
 * had to spawn commands to see.
 *
 * The bump is not ceremony. The node plane manifest names the operations its
 * resident reader serves, so a reader on a newer revision serves a set the
 * older one could not express; a node publishes the new revision and the new
 * operation set in the same manifest write rather than advertising one and
 * answering the other.
 *
 * Revision 4 adds the first streaming operation: a subscription to a worktree,
 * which replaces a consumer polling this node over `ssh` every five seconds per
 * open tree. Since revision 4, additive operations (`node-snapshot-read`,
 * `node-events-read`, `node-target-log-read`, `node-route-logs-read`,
 * `node-release-history-read`) follow the same revision rule as
 * `runtime-owner`: adding an endpoint does not bump `NODE_OBSERVATION_REVISION`,
 * so callers built against revision 4 keep working and discover new operations
 * through `node.capabilities` or `unsupported-operation`. Only a breaking change
 * to an existing operation bumps the revision.
 */
export const NODE_OBSERVATION_REVISION = '4';
export const NODE_OBSERVATION_MAX_REQUEST_BYTES = 65_536;
export const NODE_OBSERVATION_MAX_RESPONSE_BYTES = 1_048_576;
export const NODE_OBSERVATION_TIMEOUT_MS = 30_000;
/** What the listener reads before it hands the bytes to the door: a transport bound, not the envelope's. */
export const NODE_OBSERVATION_MAX_INGRESS_BYTES = 524_288;
/** Eight worktree subscriptions and every log subscription leave eight slots for independent unary reads. */
export const NODE_OBSERVATION_MAX_INFLIGHT = 16 + MAX_NODE_LOG_FOLLOWS;
export const MAX_NODE_WORKTREE_OBSERVATIONS = 8;
export const NODE_OBSERVATION_SOCKET = `${RESIDENT_WIRE_SOCKET_DIR}/node-observation.sock`;
export const NODE_OBSERVATION_SOCKET_ENV = 'DEVKIT_NODE_OBSERVATION_SOCKET';
export const NODE_OBSERVATION_INGRESS_PATH = '/v1/node-observation';
/**
 * Where this node keeps the two files its wire agent reads about the service:
 * the generated descriptor and the declaration that binds it.
 *
 * Here rather than beside the descriptor because the declaration needs it too,
 * and a constant that lives in one of two modules importing each other is a
 * cycle — the module graph answered one with a type initialised after it was
 * read, and the failure named a schema in a third file.
 */
export const NODE_OBSERVATION_SERVICE_ROOT = '/usr/local/lib/stitchdevkit/services';

/**
 * How many worktrees one caller may watch on this node at once.
 *
 * Per caller rather than per node, because the bound exists to stop one
 * consumer's panel from holding every watcher the machine can open, and a second
 * consumer is not the first one's fault. An inotify watch is a kernel resource
 * and a recursive watch on a large tree takes thousands of them.
 */
export const MAX_WORKTREE_OBSERVATIONS_PER_CALLER = 8;
/**
 * Total lifetime of one subscription, and it is the transport's ceiling rather
 * than a choice: the wire descriptor refuses a stream lifetime above 30 s, which
 * is the same bound it puts on a unary call.
 *
 * So the consumer resubscribes, and nothing is lost at the seam: the first frame
 * of every subscription is `opened` and carries the whole summary, so a reader
 * that reconnects is synchronised by the reconnection itself rather than having to
 * ask. A 30-second renewal over the wire is still one process and no tree walk,
 * against a five-second `ssh` per open tree that walked every file — which was the
 * thing worth removing, not the reconnect.
 */
export const WORKTREE_OBSERVATION_LIFETIME_MS = 30_000;
/** A quiet feed still has to look alive to everything between the ends. */
export const WORKTREE_OBSERVATION_HEARTBEAT_MS = 5_000;
/**
 * When the node closes a subscription of its own accord — inside the declared
 * lifetime, on purpose.
 *
 * Measured on a live node: a feed that runs into its declared lifetime ends with an
 * error frame (`STREAM_LIFETIME_EXCEEDED`), because from the transport's side a
 * stream that had to be cut did not finish. A consumer renewing every window would
 * then have to read an error string to tell an ordinary renewal from a real failure,
 * and the first consumer to get that wrong would log an incident every thirty
 * seconds. Closing five seconds early makes the normal end a normal end, and leaves
 * the declared lifetime as what it should be: the ceiling nobody expects to touch.
 */
export const WORKTREE_OBSERVATION_CLOSE_MS = 25_000;
export const WORKTREE_OBSERVATION_MAX_FRAME_BYTES = 262_144;
/**
 * How long a worktree stays watched after its last subscription closes: twice the
 * renewal window, so a reader that renews finds the watch it left instead of walking
 * the tree again (`createSharedWorktreeWatches`).
 */
export const WORKTREE_WATCH_LINGER_MS = 2 * WORKTREE_OBSERVATION_LIFETIME_MS;
