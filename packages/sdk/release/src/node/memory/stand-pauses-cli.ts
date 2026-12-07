import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import {
  type NodeMemoryPauseEntry,
  type NodeMemoryPauseSnapshot,
  NodeMemoryPauseSnapshotSchema,
  readNodeMemoryPauses,
  unresolvedLeftDownStands,
} from '../../run/node-memory-pauses.ts';
import { sanitizeTerminalText } from '../../terminal/terminal-presentation.ts';
import type { NodeUpdateInput } from '../update/update-lifecycle.ts';

/** Default lookback window in hours for `devkit stand-pauses` and `node-stand-pauses-read`. */
export const DEFAULT_STAND_PAUSES_HOURS = 24;

const StandPausesInputSchema = z.strictObject({
  stand: z.string().min(1).optional(),
  hours: z.number().int().positive().optional(),
});

function formatDurationMs(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

function formatRunIdentity(entry: {
  label: string | null;
  project: string | null;
  kind: string | null;
  pid: number;
}): string {
  const title = entry.label ? sanitizeTerminalText(entry.label) : `pid ${entry.pid}`;
  const details: string[] = [];
  if (entry.project) details.push(`project: ${sanitizeTerminalText(entry.project)}`);
  if (entry.kind) details.push(`kind: ${entry.kind}`);
  if (entry.label) details.push(`pid ${entry.pid}`);
  return details.length > 0 ? `${title} (${details.join(', ')})` : title;
}

function formatPauseStands(pause: NodeMemoryPauseEntry): string {
  return pause.stands
    .map((name) => {
      const safeName = sanitizeTerminalText(name);
      const reason = pause.reasons[name];
      return reason ? `${safeName} (${sanitizeTerminalText(reason)})` : safeName;
    })
    .join(', ');
}

/** Render a stand pause snapshot for human operators, keeping active and orphaned holds distinct. */
export function renderStandPauses(
  snapshot: NodeMemoryPauseSnapshot,
  options: { stand?: string; hours: number },
): string {
  if (snapshot.status === 'unavailable') {
    return `Stand pauses unavailable (${snapshot.reason}): ${sanitizeTerminalText(snapshot.detail)}\n`;
  }
  if (snapshot.status === 'unmanaged') {
    return 'This node declares no run policy (unmanaged); stand pausing is not active.\n';
  }
  const active = snapshot.pauses.filter((pause) => pause.state === 'active');
  const orphaned = snapshot.pauses.filter((pause) => pause.state === 'orphaned');
  const unknown = snapshot.pauses.filter((pause) => pause.state === 'unknown');
  const returned = snapshot.pauses.filter((pause) => pause.state === 'returned');

  if (snapshot.pauses.length === 0 && snapshot.history.length === 0) {
    if (options.stand !== undefined) {
      const safeStand = sanitizeTerminalText(options.stand);
      const configured = snapshot.configuredStands.find(
        (entry) => entry.name === options.stand,
      );
      return configured
        ? `No active hold or pause history in the last ${options.hours}h for ${safeStand} (configured in release-memory.json: ${sanitizeTerminalText(configured.reason)}).\n`
        : `No active hold or pause history in the last ${options.hours}h for ${safeStand} (not configured as a pausable stand in release-memory.json).\n`;
    }
    if (snapshot.configuredStands.length > 0) {
      const names = snapshot.configuredStands
        .map((entry) => sanitizeTerminalText(entry.name))
        .join(', ');
      return `No active stand pauses or history in the last ${options.hours}h.\nConfigured pausable stands: ${names}.\n`;
    }
    return `No active stand pauses or history in the last ${options.hours}h (no pausable stands configured in release-memory.json).\n`;
  }

  const lines: string[] = [];
  if (active.length > 0) {
    lines.push('Active holds:');
    for (const pause of active) {
      const eta =
        pause.expectedReturnAt !== null && pause.expectedDurationMs !== null
          ? `${pause.expectedReturnAt} (~${formatDurationMs(pause.expectedDurationMs)})`
          : 'unknown';
      lines.push(
        `  - ${formatRunIdentity(pause)} · since ${pause.pausedAt}`,
        `    stands: ${formatPauseStands(pause)}`,
        `    expected return: ${eta}`,
        '    Do not start manually while held; DevKit will restart it when the run ends.',
      );
    }
  }

  if (orphaned.length > 0) {
    lines.push('Orphaned holds (pausing process already exited; recovery pending):');
    for (const pause of orphaned) {
      lines.push(
        `  - ${formatRunIdentity(pause)} · paused at ${pause.pausedAt}`,
        `    stands: ${formatPauseStands(pause)}`,
        '    Recovery pending: wait for the next admitted run to settle these stands, or start the stand manually if no active hold remains.',
      );
    }
  }

  if (unknown.length > 0) {
    lines.push('Unverifiable holds (pausing process state unknown):');
    for (const pause of unknown) {
      lines.push(
        `  - ${formatRunIdentity(pause)} · paused at ${pause.pausedAt}`,
        `    stands: ${formatPauseStands(pause)}`,
      );
    }
  }

  if (returned.length > 0) {
    lines.push('Returning (settling):');
    for (const pause of returned) {
      lines.push(
        `  - ${formatRunIdentity(pause)} · stands: ${formatPauseStands(pause)} · returned at ${pause.returnedAt ?? 'unknown'} (settling)`,
      );
    }
  }

  if (snapshot.pauses.length === 0) {
    lines.push(
      `No active stand pauses${options.stand ? ` for ${sanitizeTerminalText(options.stand)}` : ''}.`,
    );
  }

  const unrecovered = unresolvedLeftDownStands(snapshot.history);
  if (unrecovered.length > 0) {
    lines.push('Unrecovered stands (last pause transition failed to return):');
    for (const stand of unrecovered) {
      const detailText = stand.detail ? ` (${sanitizeTerminalText(stand.detail)})` : '';
      lines.push(
        `  - ${sanitizeTerminalText(stand.name)} · ${stand.endedAt} · ${formatRunIdentity(stand)}${detailText}`,
      );
    }
  }

  if (snapshot.history.length > 0) {
    lines.push(`History (last ${options.hours}h):`);
    for (const entry of snapshot.history) {
      const stands = entry.stands
        .map((stand) => sanitizeTerminalText(stand.name))
        .join(', ');
      const interruptedTag = entry.interrupted ? ' [interrupted]' : '';
      const detailText = entry.detail ? ` (${sanitizeTerminalText(entry.detail)})` : '';
      lines.push(
        `  - ${entry.pausedAt} → ${entry.endedAt} · ${formatRunIdentity(entry)} · ${stands} · ${entry.outcome}${interruptedTag}${detailText}`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Command definition for `devkit stand-pauses [stand] [--hours <n>] [--json]`. */
export function standPausesCliCommand(
  input: {
    location?: Pick<NodeUpdateInput, 'platform' | 'targetRoot' | 'homeDirectory'>;
    now?: () => Date;
  } = {},
) {
  let requestedStand: string | undefined;
  let requestedHours = DEFAULT_STAND_PAUSES_HOURS;
  return defineCliCommand({
    name: 'stand-pauses',
    description:
      'Show which run currently pauses a development stand, when it is expected back, and recent pause history: [stand] [--hours <n>] [--json].',
    input: StandPausesInputSchema,
    output: NodeMemoryPauseSnapshotSchema,
    handler: ({ input: options }) => {
      requestedStand = options.stand;
      requestedHours = options.hours ?? DEFAULT_STAND_PAUSES_HOURS;
      const profileFile = input.location
        ? hostAppsPlatformPaths(input.location).profileFile
        : undefined;
      return readNodeMemoryPauses({
        ...(profileFile === undefined ? {} : { profileFile }),
        ...(requestedStand === undefined ? {} : { stand: requestedStand }),
        historyWindowMs: requestedHours * 60 * 60 * 1_000,
        ...(input.now === undefined ? {} : { now: input.now }),
      });
    },
    exitCode: (result) => (result.status === 'unavailable' ? 1 : 0),
    present: ({ result, options }) =>
      options.json
        ? `${JSON.stringify(result)}\n`
        : renderStandPauses(result, {
            ...(requestedStand === undefined ? {} : { stand: requestedStand }),
            hours: requestedHours,
          }),
  });
}
