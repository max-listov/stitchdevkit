import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { RouteLogWriterReceipt } from '../contract/route-logging.ts';
import { restartOwnedLogGenerations } from '../node/logs/log-generation-owner.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../node/logs/log-generation-storage.ts';
import { inspectRouteLogWriters } from '../node/route/route-log-writer.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import type { LogFile, ResetCheck, ResetFileResult } from './baseline-contract.ts';
import type { AppliedReset, ResetHost } from './reset-host.ts';

const WRITER_CHECK_MS = 3_000;
const WRITER_POLL_MS = 25;

/** Inode kept for a truncate, file gone for a remove. */
export async function verifyFile(
  file: LogFile,
  result: ResetFileResult,
): Promise<ResetFileResult> {
  if (result.done === 'truncated') {
    const metadata = await lstatOrNull(file.path);
    const kept =
      !!metadata?.isFile() && metadata.dev === file.dev && metadata.ino === file.ino;
    return { ...result, verified: kept, ...(kept ? {} : { detail: 'inode not kept' }) };
  }
  if (result.done === 'removed') {
    const gone = (await lstatOrNull(file.path)) === null;
    return {
      ...result,
      verified: gone,
      ...(gone ? {} : { detail: 'rotation still present' }),
    };
  }
  return result;
}

/** The ledger of each truncated route log starts again from the file as it now is. */
export async function restartLedgers(
  host: ResetHost,
  applied: AppliedReset,
): Promise<ResetCheck[]> {
  const truncated = new Set(
    applied.results
      .filter((result) => result.done === 'truncated')
      .map((result) => result.path),
  );
  const checks: ResetCheck[] = [];
  for (const route of host.routeLogs.filter((entry) =>
    truncated.has(entry.source.file),
  )) {
    const subject = `ledger:${route.routeId}:${route.source.kind}`;
    try {
      const state = await readOwnedLogState(
        ownedLogStateFile(route.stateRoot, route.source.sourceId),
      );
      if (!state) throw new Error('ledger missing');
      await restartOwnedLogGenerations({
        stateRoot: route.stateRoot,
        source: route.source,
        configDigest: state.configDigest,
        ...(host.now ? { now: host.now } : {}),
      });
      checks.push({ subject, ok: true });
    } catch (cause) {
      checks.push({ subject, ok: false, detail: describeFailure(cause) });
    }
  }
  return checks;
}

/** nginx must still hold the active files and no longer hold the removed rotations; it needs a moment to settle. */
export async function checkRouteWriters(
  host: ResetHost,
  applied: AppliedReset,
  digest: string,
): Promise<ResetCheck[]> {
  if (host.routeLogs.length === 0) return [];
  const inspect = host.inspectWriters ?? inspectRouteLogWriters;
  const removed = new Set(
    applied.results
      .filter((result) => result.done === 'removed')
      .map((result) => result.path),
  );
  const retired = applied.files
    .filter((file) => removed.has(file.path) && file.kind === 'route-rotation')
    .map((file) => ({ device: String(file.dev), inode: String(file.ino) }));
  const deadline = Date.now() + WRITER_CHECK_MS;
  let receipt: RouteLogWriterReceipt;
  do {
    receipt = await inspect({
      sources: host.routeLogs.map((route) => route.source),
      inventorySha256: digest,
      capturedAt: (host.now ?? (() => new Date()))().toISOString(),
      retired,
    });
    if (receipt.status === 'verified') break;
    await Bun.sleep(WRITER_POLL_MS);
  } while (Date.now() < deadline);
  return [
    {
      subject: 'route-writers',
      ok: receipt.status === 'verified',
      ...(receipt.status === 'verified' ? {} : { detail: receipt.reasons.join('; ') }),
    },
  ];
}
