import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import type { AppsReleaseEntry } from './console-releases.ts';
import { formatRelativeAge } from './presenters.ts';
import {
  clipPlain,
  formatDurationPrecise,
  formatStyledCell,
  formatUtcCompact,
  kvLine,
  paint,
  TUI_ANSI,
} from './tui-format.ts';

export function releaseStatusBadge(status: AppsReleaseEntry['status']): {
  readonly text: string;
  readonly tone: string;
} {
  switch (status) {
    case 'verified':
      return { text: '✓ ok', tone: TUI_ANSI.boldGreen };
    case 'failed':
      return { text: '✖ fail', tone: TUI_ANSI.boldRed };
    case 'running':
      return { text: '● run', tone: TUI_ANSI.boldYellow };
    case 'abandoned':
      return { text: '○ abnd', tone: TUI_ANSI.dimText };
    default:
      return { text: '· other', tone: TUI_ANSI.muted };
  }
}

export function formatVersionTransition(entry: AppsReleaseEntry): string {
  if (entry.version && entry.previousVersion) {
    return `${entry.previousVersion} → ${entry.version}`;
  }
  if (entry.version) return entry.version;
  return entry.sha ? entry.sha.slice(0, 7) : '—';
}

export function formatMiniDurationBar(
  durationMs: number | null,
  maxDurationMs: number,
  barWidth: number,
): string {
  if (durationMs === null || maxDurationMs <= 0 || barWidth <= 0) return '';
  const ratio = Math.max(0, Math.min(1, durationMs / maxDurationMs));
  const filled = Math.max(durationMs > 0 ? 1 : 0, Math.round(ratio * barWidth));
  const empty = Math.max(0, barWidth - filled);
  return `${'█'.repeat(filled)}${'░'.repeat(empty)}`;
}

/** Build the stage-by-stage timing breakdown inspector lines for a selected release. */
export function buildReleaseStageLines(input: {
  readonly release: AppsReleaseEntry;
  readonly nowMs: number;
  readonly innerWidth: number;
}): string[] {
  const { release, nowMs, innerWidth } = input;
  const narrow = innerWidth < 44;
  const lines: string[] = [];

  lines.push(
    kvLine('Version', paint(formatVersionTransition(release), TUI_ANSI.boldCyan)),
  );
  if (release.sha) {
    lines.push(kvLine('Commit', paint(release.sha.slice(0, 10), TUI_ANSI.softText)));
  }
  lines.push(
    kvLine(
      'Target',
      `${paint(release.environment, TUI_ANSI.cyan)} ${paint(`@ ${release.nodeId}`, TUI_ANSI.softText)}`,
    ),
  );
  lines.push(
    kvLine(
      'Started',
      `${paint(formatRelativeAge(release.startedAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(release.startedAt, true)}` : `(${formatUtcCompact(release.startedAt, false)})`, TUI_ANSI.muted)}`,
    ),
  );
  lines.push(
    kvLine(
      'Finished',
      release.finishedAt
        ? `${paint(formatRelativeAge(release.finishedAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(release.finishedAt, true)}` : `(${formatUtcCompact(release.finishedAt, false)})`, TUI_ANSI.muted)}`
        : paint('in progress', TUI_ANSI.boldYellow),
    ),
  );
  lines.push(
    kvLine(
      'Duration',
      release.durationMs !== null
        ? paint(formatDurationPrecise(release.durationMs), TUI_ANSI.boldWhite)
        : paint('— · unmeasured', TUI_ANSI.muted),
    ),
  );
  if (release.actorLabel) {
    lines.push(kvLine('Actor', paint(release.actorLabel, TUI_ANSI.dimText)));
  }

  lines.push('');
  lines.push(paint('STAGES', TUI_ANSI.boldCyan));

  if (release.stages.length === 0) {
    lines.push(paint('Per-stage timings not recorded for this release', TUI_ANSI.muted));
    const parts = [
      `total ${formatDurationPrecise(release.durationMs)}`,
      `stage ${release.stage ?? 'unknown'}`,
      ...(release.eventsCount !== null ? [`${release.eventsCount} events`] : []),
    ];
    lines.push(paint(`(${parts.join(', ')})`, TUI_ANSI.dimText));
    return lines;
  }

  const measuredDurations = release.stages
    .map((stage) => stage.durationMs)
    .filter((value): value is number => value !== null && value > 0);
  const maxStageMs = measuredDurations.length > 0 ? Math.max(...measuredDurations) : 0;
  const totalStageMs =
    release.durationMs && release.durationMs > 0
      ? release.durationMs
      : measuredDurations.reduce((sum, value) => sum + value, 0);
  const slowestStage =
    maxStageMs > 0
      ? release.stages.find((stage) => stage.durationMs === maxStageMs)?.stage
      : undefined;

  const durWidth = 7;
  const pctWidth = 4;
  const barWidth = innerWidth >= 48 ? 12 : innerWidth >= 38 ? 8 : 0;
  const nameWidth = Math.max(
    8,
    innerWidth - 4 - durWidth - pctWidth - (barWidth > 0 ? barWidth + 2 : 0),
  );

  for (const stage of release.stages) {
    const isFailed = stage.state === 'failed';
    const isRunning = stage.state === 'running';
    const isSlowest = !isFailed && stage.stage === slowestStage;
    const icon = isFailed
      ? paint('✖', TUI_ANSI.boldRed)
      : isRunning
        ? paint('●', TUI_ANSI.boldYellow)
        : isSlowest
          ? paint('★', TUI_ANSI.boldYellow)
          : paint('✓', TUI_ANSI.green);
    const nameCell = formatStyledCell(
      clipPlain(sanitizeTerminalText(stage.stage), nameWidth),
      nameWidth,
      {
        align: 'left',
        fg: isFailed
          ? TUI_ANSI.boldRed
          : isSlowest
            ? TUI_ANSI.boldYellow
            : TUI_ANSI.softText,
      },
    );
    const durCell = formatStyledCell(formatDurationPrecise(stage.durationMs), durWidth, {
      align: 'right',
      fg:
        stage.durationMs === null
          ? TUI_ANSI.muted
          : isSlowest
            ? TUI_ANSI.boldYellow
            : TUI_ANSI.white,
    });
    const pctText =
      stage.durationMs !== null && totalStageMs > 0
        ? `${Math.round((stage.durationMs / totalStageMs) * 100)}%`
        : '—';
    const pctCell = formatStyledCell(pctText, pctWidth, {
      align: 'right',
      fg: TUI_ANSI.muted,
    });
    if (barWidth > 0) {
      const barRaw =
        stage.durationMs !== null && maxStageMs > 0
          ? formatMiniDurationBar(stage.durationMs, maxStageMs, barWidth)
          : '·'.repeat(barWidth);
      const barTone = isFailed
        ? TUI_ANSI.boldRed
        : isSlowest
          ? TUI_ANSI.boldYellow
          : stage.durationMs !== null
            ? TUI_ANSI.cyan
            : TUI_ANSI.muted;
      lines.push(` ${icon} ${nameCell} ${paint(barRaw, barTone)} ${durCell} ${pctCell}`);
    } else {
      lines.push(` ${icon} ${nameCell} ${durCell} ${pctCell}`);
    }
  }
  return lines;
}
