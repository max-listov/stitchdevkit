import { rm } from 'node:fs/promises';
import { TerminalCommandSignal } from '../../../../src/terminal-command.ts';
import {
  type NodeMemoryPauseHistoryEntry,
  tryAppendPauseHistory,
} from './pause-history.ts';
import {
  buildPauseHistoryEntry,
  describeGoneStands,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  removePauseContext,
  standsPm2Holds,
  writePause,
} from './pause-records.ts';

/** Options explaining why a pause is being restored (for example, after a signal or stop failure). */
export interface ReleaseMemoryPauseRestoreOptions {
  interrupted?: boolean;
  detail?: string | null;
}

/** Minimal PM2 control surface required to return or recover paused stands. */
export interface RestorePausedStandsControl {
  online(names: readonly string[]): Promise<string[]>;
  held(): Promise<string[] | null>;
  start(names: readonly string[]): Promise<void>;
}

/** Normalize an abort or termination reason into a concise non-empty detail string for history.jsonl. */
export function describePauseInterruption(reason: unknown): string {
  if (reason instanceof TerminalCommandSignal) return `signal:${reason.signal}`;
  if (reason instanceof Error && reason.name === 'NodeRunInterruptedError') {
    return 'signal:SIGINT';
  }
  const text =
    reason instanceof Error
      ? reason.message.trim()
      : typeof reason === 'string'
        ? reason.trim()
        : String(reason).trim();
  return text.length > 0 ? text.slice(0, 200) : 'interrupted';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Return paused stands during run teardown (`restore`) or post-crash cleanup (`recover`),
 * preserving externally started stands, recording partial/full `start` failures as `left-down`
 * in `history.jsonl`, and keeping only unrecovered stands in `<pid>.json` for later recovery.
 */
export async function restoreOrRecoverPausedStands(input: {
  mode: 'restore' | 'recover';
  records: string;
  record: string;
  pause: ReleaseMemoryPause;
  context: ReleaseMemoryPauseContext | null;
  control: RestorePausedStandsControl;
  report: (line: string) => void;
  interrupted: boolean;
  detail: string | null;
  nowMs?: number;
}): Promise<string[]> {
  const alreadyOnline = await input.control.online(input.pause.stands);
  const notOnline = input.pause.stands.filter((name) => !alreadyOnline.includes(name));
  const { present: toStart, gone } = await standsPm2Holds(input.control, notOnline);

  if (input.mode === 'recover' && gone.length > 0) {
    input.report(describeGoneStands(gone));
  }

  let startError: unknown;
  let startedStands: string[] = toStart;
  let failedStands: string[] = [];
  if (toStart.length > 0) {
    try {
      await input.control.start(toStart);
    } catch (error) {
      startError = error;
      // tolerates: best-effort PM2 probe after start failure to distinguish started stands from those left down.
      const nowOnline: string[] = await input.control
        .online(toStart)
        .catch((): string[] => []);
      startedStands = toStart.filter((name) => nowOnline.includes(name));
      failedStands = toStart.filter((name) => !nowOnline.includes(name));
      if (failedStands.length === 0) failedStands = [...toStart];
    }
  }

  const nowMs = input.nowMs ?? Date.now();
  const endedAt = new Date(nowMs).toISOString();
  const returnDetail =
    input.mode === 'recover' ? 'recovered-after-owner-exit' : input.detail;
  const historyEntries: NodeMemoryPauseHistoryEntry[] = [];

  if (startedStands.length > 0) {
    historyEntries.push(
      buildPauseHistoryEntry({
        pause: input.pause,
        context: input.context,
        stands: startedStands,
        endedAt,
        interrupted: input.interrupted,
        outcome: 'returned',
        detail: returnDetail,
      }),
    );
  }
  if (alreadyOnline.length > 0) {
    historyEntries.push(
      buildPauseHistoryEntry({
        pause: input.pause,
        context: input.context,
        stands: alreadyOnline,
        endedAt,
        interrupted: input.interrupted,
        outcome: 'started-externally',
        detail: null,
      }),
    );
  }
  if (gone.length > 0) {
    historyEntries.push(
      buildPauseHistoryEntry({
        pause: input.pause,
        context: input.context,
        stands: gone,
        endedAt,
        interrupted: input.interrupted,
        outcome: 'left-down',
        detail: 'left-pm2',
      }),
    );
  }
  if (startError !== undefined && failedStands.length > 0) {
    const errorMessage = formatErrorMessage(startError);
    const prefix =
      input.mode === 'recover' ? 'recovery-start-failed' : 'restore-start-failed';
    historyEntries.push(
      buildPauseHistoryEntry({
        pause: input.pause,
        context: input.context,
        stands: failedStands,
        endedAt,
        interrupted: input.interrupted,
        outcome: 'left-down',
        detail: `${prefix}: ${errorMessage}`.slice(0, 400),
      }),
    );
  }

  await tryAppendPauseHistory(input.records, historyEntries, input.report, { nowMs });

  if (startError !== undefined) {
    const errorMessage = formatErrorMessage(startError);
    /* Keep only unrecovered stands in `<pid>.json` (without `returnedAt`) so observers flag them as orphaned and later recovery retries them. */
    await writePause(input.record, {
      ...input.pause,
      stands: failedStands,
    });
    input.report(
      `→ release memory: ALERT — ${failedStands.join(', ')} left down after ${input.mode === 'recover' ? 'recovery' : 'return'} start failed (${errorMessage}); record kept for recovery (${input.record})`,
    );
    if (input.mode === 'recover') {
      throw new Error(
        `release-memory-return-failed: ${failedStands.join(', ')} were paused by a release that ended without returning them, and starting them failed (${errorMessage}); start them with pm2 and remove ${input.record}`,
        { cause: startError },
      );
    }
    throw startError;
  }

  if (input.mode === 'restore') {
    if (toStart.length > 0) {
      await writePause(input.record, {
        ...input.pause,
        stands: toStart,
        returnedAt: endedAt,
      });
    } else {
      await rm(input.record, { force: true });
      await removePauseContext(input.records, input.pause.pid);
    }
    if (toStart.length > 0) {
      input.report(`→ release memory: started ${toStart.join(', ')} again`);
    }
    if (alreadyOnline.length > 0) {
      input.report(
        `→ release memory: ${alreadyOnline.join(', ')} already online before return; left running`,
      );
    }
    if (gone.length > 0) input.report(describeGoneStands(gone));
    return toStart;
  }

  await rm(input.record, { force: true });
  await removePauseContext(input.records, input.pause.pid);
  input.report(
    toStart.length > 0
      ? `→ release memory: started ${toStart.join(', ')} again — the release that paused them at ${input.pause.pausedAt} ended without returning them`
      : `→ release memory: the stands a release paused at ${input.pause.pausedAt} already run again; its record is removed`,
  );
  return toStart;
}
