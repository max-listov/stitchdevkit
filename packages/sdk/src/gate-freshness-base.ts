import { z } from 'zod';
import {
  compareWithReceipt,
  readReceiptTextOrMissing,
  receiptStore,
  verifyStoredReceipt,
} from './gate-freshness.ts';
import type { GateFreshnessReceipt } from './gate-freshness-snapshot.ts';
import { resolveGitBoundaries } from './gate-freshness-snapshot.ts';
import {
  type GateFreshnessEnvironment,
  wholeGateReceiptPathOf,
} from './gate-freshness-store.ts';
import type { OsAccountLookup } from './os-account.ts';
import { zodIssueLine } from './zod-issue-line.ts';

/**
 * The last whole green gate of a checkout, as the base a working gate run selects from.
 *
 * A whole run proved every test on the tree its receipt names, file by file, so a later tree owes
 * the tests that reach what changed since then. Only the whole run's receipt is a base: a
 * selective run proved only what it selected, and counting from it would leave out what the run
 * before it left out.
 *
 * `none` is a checkout without a recorded whole run (or a process that cannot name its store):
 * the caller compares as it did before. `refused` is a receipt that is there and cannot be
 * trusted — another checkout's, of a format this version does not read, altered, or unreadable —
 * and its reason is said, because a base nobody can explain is one nobody can check.
 */
export type LastWholeGate =
  | {
      readonly status: 'base';
      readonly receiptPath: string;
      readonly recordedAt: string;
      readonly worktreeFingerprint: string;
      readonly headCommit: string | null;
      /** What the base proved of each file, for a caller that must read one as it was. */
      readonly files: GateFreshnessReceipt['files'];
      /** Modified, added and deleted files since the base, sorted. */
      readonly changed: readonly string[];
    }
  | { readonly status: 'none'; readonly reason: string }
  | { readonly status: 'refused'; readonly receiptPath: string; readonly reason: string };

/** The reason as one line: a schema refusal names its issues, not the first line of its JSON. */
const firstLine = (error: unknown) =>
  error instanceof z.ZodError
    ? zodIssueLine(error)
    : ((error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '');

export async function readLastWholeGate(input: {
  root: string;
  environment?: GateFreshnessEnvironment;
  accountOf?: OsAccountLookup;
}): Promise<LastWholeGate> {
  const boundaries = await resolveGitBoundaries(input.root);
  const store = await receiptStore({ ...input, root: boundaries.realRoot });
  if (store === null)
    return {
      status: 'none',
      reason: 'no receipt store is declared (no absolute XDG_STATE_HOME or HOME)',
    };
  const receiptPath = wholeGateReceiptPathOf(store.receiptPath);
  const refused = (reason: string): LastWholeGate => ({
    status: 'refused',
    receiptPath,
    reason,
  });
  let raw: string | null;
  try {
    raw = await readReceiptTextOrMissing(receiptPath);
  } catch (error) {
    return refused(`its receipt cannot be read: ${firstLine(error)}`);
  }
  if (raw === null)
    return { status: 'none', reason: `no whole green run is recorded (${receiptPath})` };
  let receipt: GateFreshnessReceipt;
  try {
    receipt = verifyStoredReceipt(raw);
  } catch (error) {
    return refused(`its receipt is not one this version reads: ${firstLine(error)}`);
  }
  if (receipt.root !== boundaries.realRoot)
    return refused(`its receipt belongs to ${receipt.root}, not ${boundaries.realRoot}`);
  if (receipt.mode !== 'full')
    return refused(`its receipt records a ${receipt.mode} run, not a whole one`);
  const { modified, added, deleted } = await compareWithReceipt(
    receipt,
    boundaries.realRoot,
  );
  return {
    status: 'base',
    receiptPath,
    recordedAt: receipt.recordedAt,
    worktreeFingerprint: receipt.worktreeFingerprint,
    headCommit: receipt.headCommit,
    files: receipt.files,
    changed: [...new Set([...modified, ...added, ...deleted])].sort(),
  };
}
