import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalDigest } from './canonical-json.ts';
import { isMissing } from './fs-presence.ts';
import { writeNodeGateIndexEntry } from './gate-freshness-index.ts';
import {
  assertOutsideGitBoundaries,
  captureGateWorktreeSnapshot,
  type GateFreshnessFileEntry,
  type GateFreshnessMode,
  type GateFreshnessReceipt,
  GateFreshnessReceiptSchema,
  type GateWorktreeSnapshot,
  resolveGitBoundaries,
} from './gate-freshness-snapshot.ts';
import {
  type GateFreshnessEnvironment,
  type GateFreshnessStore,
  gateFreshnessReceiptWaived,
  resolveGateFreshnessStore,
  wholeGateReceiptPathOf,
  writeGateFreshnessReceipt,
} from './gate-freshness-store.ts';
import type { OsAccountLookup } from './os-account.ts';
import { Sha256HexSchema } from './wire-primitives.ts';

/**
 * Local out-of-Git receipt of the last passing gate run for a repository checkout.
 *
 * Stored in the state directory of the checkout's owner (`gate-freshness-store.ts`; never inside
 * the repository checkout or its Git directory), keyed by the canonical checkout realpath,
 * carrying the exact per-file content and executable-bit manifest proved by the gate. Any
 * subsequent file edit, revert, addition, deletion or executable-bit change makes
 * `inspectGateFreshness` report `STALE` with the exact changed-file count.
 */

const MAX_REPORTED_DIFF_LINES = 20;

export type GateFreshnessStatus =
  | {
      status: 'fresh';
      receiptPath: string;
      recordedAt: string;
      mode: GateFreshnessMode;
      worktreeFingerprint: string;
      headCommit: string | null;
      fileCount: number;
    }
  | {
      status: 'stale';
      receiptPath: string;
      recordedAt: string;
      mode: GateFreshnessMode;
      recordedFingerprint: string;
      currentFingerprint: string;
      modifiedCount: number;
      modified: string[];
      added: string[];
      deleted: string[];
      reason: string;
    }
  | {
      status: 'missing';
      receiptPath: string;
      reason: string;
    }
  | {
      status: 'invalid';
      receiptPath: string;
      reason: string;
    };

export async function receiptStore(input: {
  root: string;
  environment?: GateFreshnessEnvironment;
  receiptPath?: string;
  accountOf?: OsAccountLookup;
}): Promise<GateFreshnessStore | null> {
  /* A path the caller names is the caller's: nothing in it is given to another account. */
  if (input.receiptPath !== undefined)
    return { receiptPath: input.receiptPath, foreignOwner: null };
  return resolveGateFreshnessStore({
    root: input.root,
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.accountOf === undefined ? {} : { accountOf: input.accountOf }),
  });
}

/** A stored receipt whose digest matches its body and whose shape is this version's. */
export function verifyStoredReceipt(raw: string): GateFreshnessReceipt {
  const parsed: unknown = JSON.parse(raw);
  const record = z.record(z.string(), z.unknown()).parse(parsed);
  const storedDigest = Sha256HexSchema.parse(record.receiptDigest);
  const body = { ...record };
  delete body.receiptDigest;
  if (canonicalDigest(body) !== storedDigest) {
    throw new Error('receipt digest mismatch');
  }
  return GateFreshnessReceiptSchema.parse(parsed);
}

/**
 * Writes an out-of-Git gate freshness receipt for `root` after a passing gate run.
 *
 * Accepts either a pre-captured `snapshot` (recommended when the gate runs in a chowned
 * isolated copy) or `snapshotRoot` to hash directly.
 */
export async function recordGateFreshnessReceipt(input: {
  root: string;
  snapshot?: GateWorktreeSnapshot;
  snapshotRoot?: string;
  mode?: GateFreshnessMode;
  excludedPaths?: readonly string[];
  excludedPatterns?: readonly string[];
  now?: Date;
  environment?: GateFreshnessEnvironment;
  receiptPath?: string;
  accountOf?: OsAccountLookup;
  /** Optional node-level gate freshness index directory for resident snapshot readers. */
  nodeGateIndexDir?: string;
}): Promise<{ receiptPath: string; receipt: GateFreshnessReceipt }> {
  const boundaries = await resolveGitBoundaries(input.root);
  const store = await receiptStore({ ...input, root: boundaries.realRoot });
  if (store === null) {
    throw new Error(
      'gate-freshness-state-root-undeclared: set an absolute XDG_STATE_HOME or HOME (or supply receiptPath) to store local gate receipts outside Git',
    );
  }
  const { receiptPath } = store;
  await assertOutsideGitBoundaries(boundaries, receiptPath);
  const snapshot =
    input.snapshot ??
    (await captureGateWorktreeSnapshot({
      root: input.snapshotRoot ?? boundaries.realRoot,
      excludedPaths: input.excludedPaths,
      excludedPatterns: input.excludedPatterns,
    }));
  const files: Record<string, GateFreshnessFileEntry> = Object.create(null);
  for (const key of Object.keys(snapshot.files).sort()) {
    const entry = snapshot.files[key];
    if (entry !== undefined) files[key] = entry;
  }
  const body: Omit<GateFreshnessReceipt, 'receiptDigest'> = {
    schema: 'gate-freshness-receipt/v1',
    schemaVersion: 1,
    root: boundaries.realRoot,
    recordedAt: (input.now ?? new Date()).toISOString(),
    mode: input.mode ?? 'full',
    headCommit: snapshot.headCommit,
    excludedPaths: [...snapshot.excludedPaths],
    excludedPatterns: [...snapshot.excludedPatterns],
    worktreeFingerprint: snapshot.worktreeFingerprint,
    files,
  };
  const receipt = GateFreshnessReceiptSchema.parse({
    ...body,
    receiptDigest: canonicalDigest(body),
  });
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  await writeGateFreshnessReceipt(store, text);
  if (receipt.mode === 'full')
    await writeGateFreshnessReceipt(
      { ...store, receiptPath: wholeGateReceiptPathOf(receiptPath) },
      text,
    );
  const indexDir =
    input.nodeGateIndexDir ??
    (input.environment && 'STITCHDEVKIT_GATE_INDEX_DIR' in input.environment
      ? input.environment.STITCHDEVKIT_GATE_INDEX_DIR
      : undefined);
  if (indexDir && path.isAbsolute(indexDir)) {
    try {
      await writeNodeGateIndexEntry(indexDir, {
        root: boundaries.realRoot,
        projectId: path.basename(boundaries.realRoot),
        repositoryId: null,
        gitSha: receipt.headCommit,
        gate: receipt.mode,
        verdict: 'pass',
        recordedAt: receipt.recordedAt,
        worktreeFingerprint: receipt.worktreeFingerprint,
        durationMs: null,
      });
    } catch {
      // tolerates: best-effort node gate index update never blocks or fails a passing gate receipt.
    }
  }
  return { receiptPath, receipt };
}

function sameFileEntry(
  left: GateFreshnessFileEntry,
  right: GateFreshnessFileEntry,
): boolean {
  return (
    left.kind === right.kind &&
    left.sha256 === right.sha256 &&
    left.executable === right.executable
  );
}

export async function readReceiptTextOrMissing(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** The files of `root` as they stand against the tree `receipt` proved, each list sorted. */
export async function compareWithReceipt(
  receipt: GateFreshnessReceipt,
  root: string,
): Promise<{
  current: GateWorktreeSnapshot;
  modified: string[];
  added: string[];
  deleted: string[];
}> {
  const current = await captureGateWorktreeSnapshot({
    root,
    excludedPaths: receipt.excludedPaths,
    excludedPatterns: receipt.excludedPatterns,
  });
  const modified: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];
  for (const file of Object.keys(receipt.files)) {
    const recorded = receipt.files[file];
    if (recorded === undefined) continue;
    if (!Object.hasOwn(current.files, file)) {
      deleted.push(file);
    } else {
      const now = current.files[file];
      if (now === undefined || !sameFileEntry(recorded, now)) modified.push(file);
    }
  }
  for (const file of Object.keys(current.files)) {
    if (!Object.hasOwn(receipt.files, file)) added.push(file);
  }
  return {
    current,
    modified: modified.sort(),
    added: added.sort(),
    deleted: deleted.sort(),
  };
}

/** Compares the current Git working tree of `root` against its local out-of-Git gate receipt. */
export async function inspectGateFreshness(input: {
  root: string;
  environment?: GateFreshnessEnvironment;
  receiptPath?: string;
  accountOf?: OsAccountLookup;
  /** Default `true`: a selective gate receipt does not certify a full gate. */
  requireFull?: boolean;
}): Promise<GateFreshnessStatus> {
  const boundaries = await resolveGitBoundaries(input.root);
  let targetRoot = boundaries.realRoot;
  const store = await receiptStore({ ...input, root: targetRoot });
  if (store === null) {
    throw new Error(
      'gate-freshness-state-root-undeclared: set an absolute XDG_STATE_HOME or HOME (or supply receiptPath) to read local gate receipts',
    );
  }
  let { receiptPath } = store;
  await assertOutsideGitBoundaries(boundaries, receiptPath);
  let raw = await readReceiptTextOrMissing(receiptPath);
  /* When invoked from a subdirectory of a Git repo without its own subproject receipt, check the repo-level receipt. */
  if (
    raw === null &&
    input.receiptPath === undefined &&
    boundaries.realRoot !== boundaries.toplevel
  ) {
    const topReceiptPath = (await receiptStore({ ...input, root: boundaries.toplevel }))
      ?.receiptPath;
    if (topReceiptPath !== undefined) {
      await assertOutsideGitBoundaries(boundaries, topReceiptPath);
      const topRaw = await readReceiptTextOrMissing(topReceiptPath);
      if (topRaw !== null) {
        targetRoot = boundaries.toplevel;
        receiptPath = topReceiptPath;
        raw = topRaw;
      }
    }
  }
  if (raw === null) {
    return {
      status: 'missing',
      receiptPath,
      reason: 'no full gate receipt recorded yet',
    };
  }
  let receipt: GateFreshnessReceipt;
  try {
    receipt = verifyStoredReceipt(raw);
  } catch (error) {
    return {
      status: 'invalid',
      receiptPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (receipt.root !== targetRoot) {
    return {
      status: 'invalid',
      receiptPath,
      reason: `receipt belongs to ${receipt.root}, not ${targetRoot}`,
    };
  }
  const { current, modified, added, deleted } = await compareWithReceipt(
    receipt,
    targetRoot,
  );
  const modifiedCount = modified.length + added.length + deleted.length;
  const requireFull = input.requireFull !== false;
  if (requireFull && receipt.mode !== 'full') {
    return {
      status: 'stale',
      receiptPath,
      recordedAt: receipt.recordedAt,
      mode: receipt.mode,
      recordedFingerprint: receipt.worktreeFingerprint,
      currentFingerprint: current.worktreeFingerprint,
      modifiedCount,
      modified,
      added,
      deleted,
      reason:
        modifiedCount > 0
          ? `last recorded gate was ${receipt.mode} and ${modifiedCount} ${modifiedCount === 1 ? 'file' : 'files'} modified since`
          : `last recorded gate was ${receipt.mode}, not full`,
    };
  }
  if (
    modifiedCount === 0 &&
    current.worktreeFingerprint === receipt.worktreeFingerprint
  ) {
    return {
      status: 'fresh',
      receiptPath,
      recordedAt: receipt.recordedAt,
      mode: receipt.mode,
      worktreeFingerprint: receipt.worktreeFingerprint,
      headCommit: receipt.headCommit,
      fileCount: Object.keys(receipt.files).length,
    };
  }
  const reason =
    modifiedCount > 0
      ? `${modifiedCount} ${modifiedCount === 1 ? 'file' : 'files'} modified since last ${receipt.mode} gate`
      : `worktree fingerprint differs from recorded ${receipt.mode} gate`;
  return {
    status: 'stale',
    receiptPath,
    recordedAt: receipt.recordedAt,
    mode: receipt.mode,
    recordedFingerprint: receipt.worktreeFingerprint,
    currentFingerprint: current.worktreeFingerprint,
    modifiedCount,
    modified,
    added,
    deleted,
    reason,
  };
}

/** The tree a passing gate proved, for its receipt, or why it could not be taken. */
export type GateFreshnessProof =
  | { snapshot: GateWorktreeSnapshot }
  | { unrecorded: string };

const failureText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/**
 * The tree a gate proves, taken from `snapshotRoot` (the gate's own copy, or `root` itself) while
 * the run still owns it, for the receipt of `root` its caller records once the gate is green.
 * `null` when this run keeps no receipt: a release waives it (`gateFreshnessReceiptWaived`) or the
 * checkout's store cannot be named. A failure here never fails the gate; it is the answer.
 */
export async function captureGateFreshnessProof(input: {
  root: string;
  snapshotRoot?: string;
  environment: Readonly<Record<string, string | undefined>>;
  excludedPaths?: readonly string[];
  excludedPatterns?: readonly string[];
}): Promise<GateFreshnessProof | null> {
  if (gateFreshnessReceiptWaived(input.environment) !== null) return null;
  try {
    const store = await resolveGateFreshnessStore({
      root: input.root,
      environment: input.environment,
    });
    if (store === null) return null;
    return {
      snapshot: await captureGateWorktreeSnapshot({
        root: input.snapshotRoot ?? input.root,
        excludedPaths: input.excludedPaths,
        excludedPatterns: input.excludedPatterns,
      }),
    };
  } catch (error) {
    return { unrecorded: failureText(error) };
  }
}

/**
 * Writes the gate receipt of `root` from what its green gate proved, and answers the line its
 * caller prints. `mode` says what the run owed: `full` by default, `selective` for a run that
 * proved the tests its change can reach. A receipt that cannot be written is said and never turns
 * the gate red.
 */
export async function recordGateFreshnessProof(input: {
  root: string;
  proof: GateFreshnessProof;
  mode?: GateFreshnessMode;
  environment: Readonly<Record<string, string | undefined>>;
  now?: Date;
  /** The account database; a test names homes of its own instead of real accounts' ones. */
  accountOf?: OsAccountLookup;
}): Promise<{ written: boolean; line: string }> {
  const unwritten = (reason: string) => ({
    written: false,
    line: `gate passed, but local freshness receipt was not written: ${reason}`,
  });
  if ('unrecorded' in input.proof) return unwritten(input.proof.unrecorded);
  try {
    const { receiptPath } = await recordGateFreshnessReceipt({
      root: input.root,
      snapshot: input.proof.snapshot,
      mode: input.mode ?? 'full',
      environment: input.environment,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.accountOf === undefined ? {} : { accountOf: input.accountOf }),
    });
    return { written: true, line: `gate freshness receipt: ${receiptPath}` };
  } catch (error) {
    return unwritten(failureText(error));
  }
}

/** Formats a gate freshness verdict for terminal output. */
export function formatGateFreshness(result: GateFreshnessStatus): string {
  if (result.status === 'fresh') {
    return `gate: fresh (recorded ${result.recordedAt}, fingerprint ${result.worktreeFingerprint.slice(0, 12)}, ${result.fileCount} files)`;
  }
  if (result.status === 'missing') {
    return `gate: STALE (${result.reason})`;
  }
  if (result.status === 'invalid') {
    return `gate: STALE (invalid gate receipt: ${result.reason})`;
  }
  const lines = [`gate: STALE (${result.reason}; recorded ${result.recordedAt})`];
  const entries = [
    ...result.modified.map((file) => `  M ${file}`),
    ...result.added.map((file) => `  A ${file}`),
    ...result.deleted.map((file) => `  D ${file}`),
  ];
  for (const entry of entries.slice(0, MAX_REPORTED_DIFF_LINES)) lines.push(entry);
  if (entries.length > MAX_REPORTED_DIFF_LINES) {
    lines.push(`  ... and ${entries.length - MAX_REPORTED_DIFF_LINES} more`);
  }
  return lines.join('\n');
}
