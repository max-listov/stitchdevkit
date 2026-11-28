import { lstatOrNull } from '../../../src/index.ts';
import type { RouteLogWriterReceipt } from '../contract/route-logging.ts';
import type { Pm2HostProcess } from '../host-apps/pm2/process.ts';
import { restartOwnedLogGenerations } from '../node/logs/log-generation-owner.ts';
import {
  ownedLogStateFile,
  readOwnedLogState,
} from '../node/logs/log-generation-storage.ts';
import { inspectRouteLogWriters } from '../node/route/route-log-writer.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import type {
  LogFile,
  LogInventory,
  ResetCheck,
  ResetFileResult,
} from './baseline-contract.ts';
import type { AppliedReset, ProcessBefore, ResetHost } from './reset-host.ts';
import { EpochResetRefusal } from './reset-refusal.ts';
import type { Pm2Read } from './resources.ts';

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

/**
 * The state every PM2 target of the manifest is in before the first file changes. A reset
 * whose processes cannot be proven now cannot be proven afterwards, so an unreachable PM2, a
 * target missing from its answer, or a PM2 log source the inventory could not list refuses
 * the reset while no file has been touched.
 */
export function recordProcessesBefore(
  subject: ResetHost['subject'],
  pm2: Pm2Read,
  inventoryUnavailable: LogInventory['unavailable'],
): Map<string, ProcessBefore> {
  const names = subject.pm2Targets.map((target) => target.processName);
  if (pm2.status !== 'ok')
    throw new EpochResetRefusal(
      'pm2-unavailable',
      `pm2 is not readable (${pm2.reason}); processes ${names.join(', ') || 'none'}`,
    );
  const unreadable = new Set(pm2.rejectedNames);
  const before = new Map<string, ProcessBefore>();
  const missing: string[] = [];
  for (const name of names) {
    const row = pm2.processes.find((candidate) => candidate.name === name);
    if (!row || unreadable.has(name) || unreadable.has(null)) {
      missing.push(name);
      continue;
    }
    before.set(name, {
      pmId: row.pm_id,
      pid: row.pid ?? null,
      pmUptime: row.pm2_env.pm_uptime,
      restarts: row.pm2_env.restart_time,
      status: row.pm2_env.status,
    });
  }
  if (missing.length > 0)
    throw new EpochResetRefusal(
      'pm2-target-missing',
      `no usable PM2 row for ${missing.join(', ')}`,
    );
  const unlisted = inventoryUnavailable
    .filter((entry) => names.includes(entry.origin))
    .map((entry) => `${entry.origin}: ${entry.reason}`);
  if (unlisted.length > 0)
    throw new EpochResetRefusal(
      'pm2-unavailable',
      `PM2 log files not listed: ${unlisted.join(', ')}`,
    );
  return before;
}

/** What differs between a process before the reset and the row PM2 reports for it now. */
function processChanges(before: ProcessBefore, row: Pm2HostProcess): string[] {
  const changes: string[] = [];
  if (row.pm2_env.status !== 'online') changes.push(`status ${row.pm2_env.status}`);
  if (row.pm_id !== before.pmId) changes.push(`pm_id ${before.pmId} -> ${row.pm_id}`);
  if ((row.pid ?? null) !== before.pid)
    changes.push(`pid ${before.pid} -> ${row.pid ?? null}`);
  if (row.pm2_env.pm_uptime !== before.pmUptime)
    changes.push(`pm_uptime ${before.pmUptime} -> ${row.pm2_env.pm_uptime}`);
  if (row.pm2_env.restart_time > before.restarts)
    changes.push(`restarts ${before.restarts} -> ${row.pm2_env.restart_time}`);
  return changes;
}

/**
 * Every PM2 process of the manifest is the process it was and still online: same `pm_id`,
 * `pid` and `pm_uptime` (a replacement or restart changes them even when the restart counter
 * does not), restart count not grown. A target with no recorded state, or one PM2 cannot be
 * asked about, fails its check; it never drops out of the list.
 */
export async function checkProcesses(
  host: ResetHost,
  applied: AppliedReset,
): Promise<ResetCheck[]> {
  const after = await host.readPm2();
  return host.subject.pm2Targets.map((target): ResetCheck => {
    const subject = `pm2:${target.processName}`;
    const before = applied.processesBefore.get(target.processName);
    if (before === undefined)
      return { subject, ok: false, detail: 'pm2-baseline-missing' };
    if (after.status !== 'ok')
      return { subject, ok: false, detail: `pm2-${after.reason}` };
    const row = after.processes.find(
      (candidate) => candidate.name === target.processName,
    );
    if (!row) return { subject, ok: false, detail: 'process-missing' };
    const changes = processChanges(before, row);
    return changes.length === 0
      ? { subject, ok: true }
      : { subject, ok: false, detail: changes.join(', ') };
  });
}
