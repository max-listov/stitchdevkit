import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ProcessInstanceSchema } from 'stitchkit/process';
import type { z } from 'zod';
import { lstatOrNull, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import {
  type NodeMemoryPauseHistoryEntry,
  NodeMemoryPauseHistoryEntrySchema,
  type NodeMemoryPauseOutcome,
  tryAppendPauseHistory,
} from './pause-history.ts';
import {
  narrowPauseRecord,
  PAUSE_CONTEXT_DIRECTORY,
  PauseContextReadError,
  type ReleaseMemoryPause,
  type ReleaseMemoryPauseContext,
  readPauseContext,
  readPauseContextFileOrNull,
  removePauseContext,
  standKindOf,
  writePause,
} from './pause-records.ts';
import type { ReleaseMemoryStandKind } from './systemd-stand-control.ts';

/** Assemble a validated pause history journal entry for a subset of stands from a pause record. */
export function buildPauseHistoryEntry(input: {
  pause: ReleaseMemoryPause;
  context: ReleaseMemoryPauseContext | null;
  stands: readonly string[];
  endedAt: string;
  interrupted: boolean;
  outcome: NodeMemoryPauseOutcome;
  detail: string | null;
}): NodeMemoryPauseHistoryEntry {
  return NodeMemoryPauseHistoryEntrySchema.parse({
    schema: 'release-memory-pause-history/v1',
    pid: input.pause.pid,
    admissionId: input.context?.admissionId ?? null,
    label: input.context?.label ?? null,
    project: input.context?.project ?? null,
    kind: input.context?.kind ?? null,
    stands: input.stands.map((name) => ({
      name,
      reason: input.context?.reasons[name] ?? null,
    })),
    pausedAt: input.pause.pausedAt,
    endedAt: input.endedAt,
    interrupted: input.interrupted,
    outcome: input.outcome,
    detail: input.detail,
  });
}

/** Minimal supervisor control surface needed to judge and restore paused stands. */
export interface PauseRecordPm2 {
  held(names?: readonly string[]): Promise<string[] | null>;
  fallen(names: readonly string[]): Promise<string[] | null>;
  start(names: readonly string[]): Promise<void>;
}

/**
 * The paused stands the supervisor still holds, and the ones it no longer does.
 *
 * A stand is paused by name, and while it is paused something else can delete that app from PM2
 * or remove the systemd unit file. A stand no longer held has nothing to start; it is named, and
 * its owner registers or restores it again. A supervisor that cannot be read is asked to start
 * them all, which is what it was asked before.
 */
export async function standsPm2Holds(
  control: Pick<PauseRecordPm2, 'held'>,
  names: readonly string[],
): Promise<{ present: string[]; gone: string[] }> {
  if (names.length === 0) return { present: [], gone: [] };
  const held = await control.held(names);
  if (held === null) return { present: [...names], gone: [] };
  return {
    present: names.filter((name) => held.includes(name)),
    gone: names.filter((name) => !held.includes(name)),
  };
}

export function describeGoneStands(
  gone: readonly string[],
  supervisor: ReleaseMemoryStandKind = 'pm2',
): string {
  if (supervisor === 'systemd') {
    return `→ release memory: ${gone.join(', ')} left systemd while paused (no loaded unit of that name exists now); nothing to start — their owner restores them`;
  }
  return `→ release memory: ${gone.join(', ')} left PM2 while paused (no app of that name is registered now); nothing to start — their owner registers them again`;
}

function supervisorLabelFor(
  stands: readonly string[],
  standKinds: ReleaseMemoryPause['standKinds'],
): { label: string; logsHint: string } {
  let hasPm2 = false;
  let hasSystemd = false;
  for (const name of stands) {
    if (standKindOf(standKinds, name) === 'systemd') hasSystemd = true;
    else hasPm2 = true;
  }
  if (hasPm2 && hasSystemd) {
    return { label: 'PM2/systemd', logsHint: 'their pm2/journalctl logs' };
  }
  if (hasSystemd) {
    return { label: 'systemd', logsHint: 'their journalctl logs' };
  }
  return { label: 'PM2', logsHint: 'their pm2 logs' };
}

/**
 * Judge stands a run returned: remove the record when they stayed up, start once more the ones
 * their supervisor gave up on, and name the ones that fell after that. A return younger than
 * `settleMs` and a supervisor that cannot be read are left for the next reader, and said: a record
 * nobody has judged is not a stand known to be up.
 */
export async function settleReturnedStands(input: {
  record: string;
  records?: string;
  pause: ReleaseMemoryPause;
  context?: ReleaseMemoryPauseContext | null;
  returnedAt: string;
  control: Pick<PauseRecordPm2, 'fallen' | 'start'>;
  report: (line: string) => void;
  now: number;
  settleMs: number;
}): Promise<string[]> {
  const stands = input.pause.stands.join(', ');
  if (input.now - Date.parse(input.returnedAt) < input.settleMs) {
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, not judged yet (${input.settleMs / 1_000} s after a return)`,
    );
    return [];
  }
  const fallen = await input.control.fallen(input.pause.stands);
  if (fallen === null) {
    const { label } = supervisorLabelFor(input.pause.stands, input.pause.standKinds);
    input.report(
      `→ release memory: ${stands} returned at ${input.returnedAt}, and ${label} cannot be read to judge them; the record is kept (${input.record})`,
    );
    return [];
  }
  const records = input.records ?? path.dirname(input.record);
  if (fallen.length === 0) {
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    return [];
  }
  const context =
    input.context !== undefined
      ? input.context
      : // tolerates: corrupt pause context sidecar must not block settling a returned stand.
        await readPauseContext(records, input.pause).catch(() => null);
  const nowIso = new Date(input.now).toISOString();
  const { label, logsHint } = supervisorLabelFor(fallen, input.pause.standKinds);
  if (input.pause.startedOnceMore) {
    await tryAppendPauseHistory(
      records,
      [
        buildPauseHistoryEntry({
          pause: input.pause,
          context,
          stands: fallen,
          endedAt: nowIso,
          interrupted: false,
          outcome: 'left-down',
          detail: 'fell-again-after-retry',
        }),
      ],
      input.report,
      { nowMs: input.now },
    );
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.pause.returnedAt}, they fell, and one more start did not keep them up; read ${logsHint}`,
    );
    return [];
  }
  try {
    await input.control.start(fallen);
  } catch (cause) {
    const causeMessage = cause instanceof Error ? cause.message : String(cause);
    await tryAppendPauseHistory(
      records,
      [
        buildPauseHistoryEntry({
          pause: input.pause,
          context,
          stands: fallen,
          endedAt: nowIso,
          interrupted: false,
          outcome: 'left-down',
          detail: `retry-start-failed: ${causeMessage}`,
        }),
      ],
      input.report,
      { nowMs: input.now },
    );
    await rm(input.record, { force: true });
    await removePauseContext(records, input.pause.pid);
    input.report(
      `→ release memory: ${fallen.join(', ')} left down — a release returned them at ${input.returnedAt}, they fell, and ${label} refused to start them once more (${causeMessage}); read ${logsHint}`,
    );
    return [];
  }
  await tryAppendPauseHistory(
    records,
    [
      buildPauseHistoryEntry({
        pause: input.pause,
        context,
        stands: fallen,
        endedAt: nowIso,
        interrupted: false,
        outcome: 'started-again',
        detail: null,
      }),
    ],
    input.report,
    { nowMs: input.now },
  );
  await writePause(
    input.record,
    narrowPauseRecord(input.pause, fallen, { returnedAt: nowIso, startedOnceMore: true }),
  );
  input.report(
    `→ release memory: started ${fallen.join(', ')} once more — returned by a release at ${input.returnedAt}, and ${label} did not keep them up`,
  );
  return fallen;
}

/** Remove orphaned `context/<pid>.json` sidecars whose `<pid>.json` is gone and writer exited. */
export async function sweepOrphanedPauseContexts(
  records: string,
  owner: (
    pid: number,
    instance: z.infer<typeof ProcessInstanceSchema>,
  ) => Promise<'running' | 'gone' | 'unknown'>,
): Promise<void> {
  const contextDir = path.join(records, PAUSE_CONTEXT_DIRECTORY);
  const contextNames = await orNullWhenAbsent(() => readdir(contextDir));
  if (contextNames === null || contextNames.length === 0) return;
  const remaining = new Set(
    ((await orNullWhenAbsent(() => readdir(records))) ?? []).filter((entry) =>
      entry.endsWith('.json'),
    ),
  );
  for (const name of contextNames) {
    if (!name.endsWith('.json') || remaining.has(name)) continue;
    const contextFile = path.join(contextDir, name);
    let context: ReleaseMemoryPauseContext | null;
    try {
      context = await readPauseContextFileOrNull(contextFile);
    } catch (error) {
      if (error instanceof PauseContextReadError && error.reason === 'record-invalid') {
        /* Atomic writes prevent partial sidecars; a corrupt unmatched file is safe to sweep once absence of `<pid>.json` is re-checked. */
        if ((await lstatOrNull(path.join(records, name))) === null) {
          await rm(contextFile, { force: true });
        }
      }
      continue;
    }
    if (context === null) continue;
    /* Preserve sidecars whose writer is still alive (or unverifiable) to avoid racing between `writePauseContext` and `writePause`. */
    const status = await owner(context.pid, context.process);
    if (status !== 'gone') continue;
    if ((await lstatOrNull(path.join(records, name))) !== null) continue;
    await rm(contextFile, { force: true });
  }
}
