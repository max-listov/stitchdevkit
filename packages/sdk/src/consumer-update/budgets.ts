/*
 * Every finite budget of the consumer update protocol, named once. A budget is a
 * deliberate bound on how long a stage waits, how much it reads or how many records
 * it enumerates; the value and its reason live here so no stage repeats a number.
 */

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

/** An admission receipt grants authority for at most this long. */
export const AUTHORITY_VALIDITY_MAX_MS = 15 * MINUTE_MS;
/** Cutover evidence is accepted only this soon after it was captured. */
export const CUTOVER_EVIDENCE_FRESHNESS_MS = MINUTE_MS;
/** A native owner proof is admissible only this soon after it was captured. */
export const OWNER_PROOF_FRESHNESS_MS = 3 * MINUTE_MS;

/** How long a worker waits for admission, and the most any caller may ask for. */
export const ADMISSION_WAIT_MAX_MS = 3 * MINUTE_MS;
/** A launch intent may not outlive the admission wait plus the issuer round trip. */
export const LAUNCH_VALIDITY_MS = ADMISSION_WAIT_MAX_MS + 90 * SECOND_MS;
/** Waiting for the exclusive consumer lock or the owner transition lock. */
export const OWNER_LOCK_TIMEOUT_MS = 30 * SECOND_MS;
/** The held lock descriptor is touched this often unless a test narrows it. */
export const HEARTBEAT_INTERVAL_MS = 15 * SECOND_MS;
/** The widest heartbeat interval accepted between two checks of the held lock. */
export const HEARTBEAT_INTERVAL_MAX_MS = 30 * SECOND_MS;

/** An owner record, such as a lease or an admission response. */
export const OWNER_RECORD_MAX_BYTES = 256 * 1024;
/** Small metadata read from a consumer root: lock owner, cutover evidence, the owner of an earlier layout. */
export const OWNER_METADATA_MAX_BYTES = 16 * 1024;

/** Live leases the owner state directory may hold; stale ones are reaped before this is reached. */
export const LEASE_INVENTORY_MAX = 256;
/** Leases awaiting admission that one status read will observe. */
export const PENDING_LEASES_MAX = 8;
/** Owner state entries one reaping pass will examine. */
export const REAP_SCAN_MAX = 4096;
/** Crash records of dead workers a consumer keeps; older ones are dropped first. */
export const CRASH_RECORDS_MAX = 8;
/** Descriptors of one worker the held-lock proof will read. */
export const DESCRIPTOR_INVENTORY_MAX = 4096;
/** Output of one `ps` or `lsof` listing a native reader accepts. */
export const PROCESS_LISTING_MAX_BYTES = 2 * 1024 * 1024;
/** One `ps`, `lsof` or process-state query on Darwin, and the quicker per-process one. */
export const DARWIN_TOOL_TIMEOUT_MS = 5 * SECOND_MS;
export const DARWIN_QUICK_TOOL_TIMEOUT_MS = 2 * SECOND_MS;
/** Bytes of one process command line a native reader accepts. */
export const NATIVE_ARGV_MAX_BYTES = 2 * 1024 * 1024;

/*
 * Install and follow-through run the consumer's own scripts, so their budgets bound a
 * stuck child rather than a typical run. A cold-cache `bun install --frozen-lockfile`
 * of a 418-package consumer measured 0.55 s with a warm network path; a transaction runs
 * it up to three times, and a consumer's gate commands may rebuild every artifact.
 * Ten minutes per install and thirty per follow-through command are therefore several
 * orders above measured cost and still finite.
 */
export const INSTALL_COMMAND_TIMEOUT_MS = 10 * MINUTE_MS;
export const FOLLOW_THROUGH_COMMAND_TIMEOUT_MS = 30 * MINUTE_MS;
/**
 * Follow-through output relayed to the worker's stderr. The controller refuses a worker whose
 * stderr passes 1 MiB (`MAX_WORKER_OUTPUT_BYTES`), so the relay stays at half of it and leaves
 * the rest to the worker's own lines.
 */
export const FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES = 512 * 1024;
/**
 * What a verdict quotes of a failed follow-through command: its last lines, enough for a refusal
 * and the frame around it, well inside the verdict's own 4096-byte bound.
 */
export const FOLLOW_THROUGH_OUTPUT_TAIL_LINES = 20;
export const FOLLOW_THROUGH_OUTPUT_TAIL_MAX_BYTES = 2048;
