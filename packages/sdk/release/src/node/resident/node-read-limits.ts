export const MAX_RESIDENT_NODE_READ_RESPONSE_BYTES = 4 * 1_048_576;
/** One byte in the Unix frame belongs to the newline delimiter. */
export const UNIX_READ_PAYLOAD_BYTES = MAX_RESIDENT_NODE_READ_RESPONSE_BYTES - 1;
