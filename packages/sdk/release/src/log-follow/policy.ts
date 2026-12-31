/**
 * How long one log subscription may live, as the contract declares it. A reader opens the next one
 * with the last cursor it was given, and the cursor of a managed application is kept for 15 minutes,
 * so a subscription ends well inside that.
 */
export const LOG_FOLLOW_LIFETIME_MS = 600_000;
/**
 * When the node ends a subscription by itself, inside the declared lifetime: a stream cut at its
 * lifetime ends with an error frame, and an ordinary renewal must not read as a failure.
 */
export const LOG_FOLLOW_CLOSE_MS = 590_000;
/** A quiet log still has to look alive to everything between the two ends. */
export const LOG_FOLLOW_HEARTBEAT_MS = 15_000;
/** The largest page one frame may carry, in bytes of log text. */
export const LOG_FOLLOW_MAX_PAGE_BYTES = 262_144;
/** A page of text with every byte escaped, and its lines beside its entries, stays under this. */
export const LOG_FOLLOW_MAX_FRAME_BYTES = 4 * 1_048_576;
/** What one subscription may carry in its whole life. */
export const LOG_FOLLOW_MAX_STREAM_BYTES = 256 * 1_048_576;
/**
 * What a service that serves followed logs declares for its streams: without it a node's agent holds
 * a stream to the limits of one answer. No stream of either service asks for more.
 */
export const LOG_FOLLOW_STREAM_LIMITS = {
  responseBytes: LOG_FOLLOW_MAX_STREAM_BYTES,
  lifetimeMs: LOG_FOLLOW_LIFETIME_MS,
} as const;
/** The least time between two reads of one log that is being written without a stop. */
export const LOG_FOLLOW_READ_GAP_MS = 250;
/** One reader may not hold every subscription of the node: another reader is not at fault. */
export const MAX_LOG_FOLLOWS_PER_CALLER = 8;
export const MAX_NODE_LOG_FOLLOWS = 16;
