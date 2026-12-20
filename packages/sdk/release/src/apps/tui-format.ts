import type { HostAppRow } from '../host-apps/contract.ts';
import {
  clipTerminalText,
  formatTerminalBytes,
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import { appsGroupChildLabel, isCollapsedAdHocRow } from './console-group-identity.ts';
import { measuredRowMetric } from './console-metrics.ts';
import type { AppsHostMetrics, AppsPauseFact } from './console-telemetry.ts';
import { type AppsGroupSummary, describeAppsGroupState } from './console-tree.ts';

const ESC = String.fromCharCode(27);
const sgr = (codes: string) => `${ESC}[${codes}m`;

export const TUI_ANSI = {
  reset: sgr('0'),
  fgReset: sgr('39;22'),
  bold: sgr('1'),
  dim: sgr('2'),
  cyan: sgr('36'),
  boldCyan: sgr('1;36'),
  green: sgr('32'),
  boldGreen: sgr('1;32'),
  yellow: sgr('33'),
  boldYellow: sgr('1;33'),
  red: sgr('31'),
  boldRed: sgr('1;31'),
  magenta: sgr('35'),
  boldMagenta: sgr('1;35'),
  white: sgr('97'),
  boldWhite: sgr('1;97'),
  muted: sgr('90'),
  border: sgr('38;5;240'),
  borderFocus: sgr('36'),
  badgeBg: sgr('1;30;46'),
  activityBg: sgr('48;5;235'),
  selectedBg: sgr('48;5;236'),
  softText: sgr('38;5;250'),
  dimText: sgr('38;5;244'),
};

export function paint(text: string, tone: string): string {
  const clean = sanitizeTerminalText(text);
  return tone ? `${tone}${clean}${TUI_ANSI.reset}` : clean;
}

export const APPS_HELP_LINES = [
  '1 / 2             switch between Processes and Releases views',
  'R                 jump to Releases for selected project (or reload logs/failures)',
  'n / m / N         cycle node · toggle overlay merge · open Nodes & Overlay picker',
  '↑ / ↓ or j / k    select group/process/release or scroll inspector / evidence',
  'Space / Enter     fold/expand group; Enter on role opens full details',
  'g                 toggle grouped ↔ flat (Processes) or Global ↔ Project (Releases)',
  '[ / ]             cycle project filter in Releases view',
  'o                 toggle completed oneshot/init jobs',
  'i                 toggle right-hand inspector pane',
  'l / f             logs / failure evidence',
  '/                 search inventory (name, project, selector, state, node, env)',
  'Tab / ← / →       fold/parent or switch focus between table & inspector',
  'PgUp / PgDn       page inventory, releases or evidence',
  'Home / End        first / last item; follow tail in evidence',
  's / u / r / d     stop / start / restart / delete local group or process (d in Nodes saves default)',
  'y / n / Escape    confirm / cancel pending action',
  'p                 pause / resume live refresh',
  '?                 show this help',
  'b / Escape        return to inventory',
  'q / Ctrl+C        close console',
  'apps list --json  structured automation output',
];

/** Human-readable duration with tenths of a second for stage and release timings. */
export function formatDurationPrecise(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 3_600) {
    return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

/** Shared key-value row formatting for inspector cards. */
export function kvLine(label: string, value: string): string {
  return `${TUI_ANSI.muted}${label.padEnd(10)}${TUI_ANSI.reset} ${value}`;
}

/** Compact UTC timestamp formatting shared across single-row and group inspectors. */
export function formatUtcCompact(iso: string, narrow: boolean): string {
  return narrow
    ? `${iso.slice(5, 16).replace('T', ' ')}Z`
    : `${iso.slice(0, 19).replace('T', ' ')}Z`;
}

/** Clip untrusted text to fit `width` terminal cells with an ellipsis when truncated. */
export function clipPlain(text: string, width: number): string {
  const clean = sanitizeTerminalText(text);
  const limit = Math.max(0, Math.floor(width));
  if (limit === 0) return '';
  if (terminalWidth(clean) <= limit) return clean;
  if (limit === 1) return clipTerminalText(clean, 1);
  return `${clipTerminalText(clean, limit - 1)}…`;
}

/** Pad an already-styled fragment to exact terminal cell width, preserving exact alignment. */
export function padStyled(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width));
  const clipped = clipTerminalText(text, limit);
  const deficit = Math.max(0, limit - terminalWidth(clipped));
  return `${clipped}${' '.repeat(deficit)}`;
}

/** Format a plain text value into an exact cell with optional alignment, foreground and row background. */
export function formatStyledCell(
  text: string,
  width: number,
  options: {
    readonly align?: 'left' | 'right';
    readonly fg?: string;
    readonly bg?: string;
  } = {},
): string {
  const limit = Math.max(0, Math.floor(width));
  const clipped = clipPlain(text, limit);
  const deficit = Math.max(0, limit - terminalWidth(clipped));
  const spaces = ' '.repeat(deficit);
  const fg = options.fg ?? '';
  const bg = options.bg ?? '';
  const styled = fg ? `${fg}${clipped}${TUI_ANSI.fgReset}` : clipped;
  const content = options.align === 'right' ? `${spaces}${styled}` : `${styled}${spaces}`;
  return bg || fg ? `${bg}${content}${TUI_ANSI.reset}` : content;
}

/** Format an application cell (`alias/process` or collapsed `alias` for solo ad-hoc rows). */
export function formatAppCell(
  row: HostAppRow,
  width: number,
  selected: boolean,
  bg: string,
): string {
  const limit = Math.max(0, Math.floor(width));
  const marker = selected ? '› ' : '  ';
  const alias = sanitizeTerminalText(row.alias);
  const collapsedAdHoc = isCollapsedAdHocRow(row);
  const proc = sanitizeTerminalText(row.process);
  const full = collapsedAdHoc ? `${marker}${alias}` : `${marker}${alias}/${proc}`;
  const fullWidth = terminalWidth(full);
  if (limit <= 2) {
    return formatStyledCell(full, limit, {
      fg: selected ? TUI_ANSI.boldCyan : TUI_ANSI.softText,
      bg,
    });
  }
  const clipped = fullWidth > limit ? `${clipTerminalText(full, limit - 1)}…` : full;
  const deficit = Math.max(0, limit - terminalWidth(clipped));
  const slashIndex = collapsedAdHoc ? -1 : clipped.indexOf('/');
  const markerPart = clipped.slice(0, 2);
  const markerTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.muted;
  let body: string;
  if (slashIndex > 2) {
    const aliasPart = clipped.slice(2, slashIndex);
    const procPart = clipped.slice(slashIndex + 1);
    const aliasTone = selected ? TUI_ANSI.boldWhite : TUI_ANSI.softText;
    const procTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.white;
    body = `${aliasTone}${aliasPart}${TUI_ANSI.fgReset}${TUI_ANSI.muted}/${TUI_ANSI.fgReset}${procTone}${procPart}${TUI_ANSI.fgReset}`;
  } else {
    const nameTone = selected ? TUI_ANSI.boldWhite : TUI_ANSI.white;
    body = `${nameTone}${clipped.slice(2)}${TUI_ANSI.fgReset}`;
  }
  return `${bg}${markerTone}${markerPart}${TUI_ANSI.fgReset}${body}${' '.repeat(deficit)}${TUI_ANSI.reset}`;
}

/** Format a multi-role group header (`▼ alias` / `▶ alias`) with exact cell width. */
export function formatGroupHeaderCell(
  group: AppsGroupSummary,
  width: number,
  selected: boolean,
  bg: string,
): string {
  const limit = Math.max(0, Math.floor(width));
  const marker = selected ? '› ' : '  ';
  const caret = group.collapsed ? '▶ ' : '▼ ';
  const name = sanitizeTerminalText(group.alias);
  const full = `${marker}${caret}${name}`;
  if (limit <= 4) {
    return formatStyledCell(full, limit, {
      fg: selected ? TUI_ANSI.boldCyan : TUI_ANSI.boldWhite,
      bg,
    });
  }
  const clipped =
    terminalWidth(full) > limit ? `${clipTerminalText(full, limit - 1)}…` : full;
  const deficit = Math.max(0, limit - terminalWidth(clipped));
  const markerTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.muted;
  const caretTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.cyan;
  const titlePart = clipped.slice(4);
  return `${bg}${markerTone}${clipped.slice(0, 2)}${TUI_ANSI.fgReset}${caretTone}${clipped.slice(2, 4)}${TUI_ANSI.fgReset}${TUI_ANSI.boldWhite}${titlePart}${TUI_ANSI.fgReset}${' '.repeat(deficit)}${TUI_ANSI.reset}`;
}

/** Format a nested role or process row inside an expanded group (`├─ name` / `└─ name`). */
export function formatTreeChildCell(
  row: HostAppRow,
  branch: 'mid' | 'last',
  width: number,
  selected: boolean,
  bg: string,
  childLabel?: string,
): string {
  const limit = Math.max(0, Math.floor(width));
  const marker = selected ? '› ' : '  ';
  const glyph = branch === 'last' ? '└─ ' : '├─ ';
  const proc = sanitizeTerminalText(childLabel ?? appsGroupChildLabel(row));
  const full = `${marker}${glyph}${proc}`;
  if (limit <= 5) {
    return formatStyledCell(full, limit, {
      fg: selected ? TUI_ANSI.boldCyan : TUI_ANSI.white,
      bg,
    });
  }
  const clipped =
    terminalWidth(full) > limit ? `${clipTerminalText(full, limit - 1)}…` : full;
  const deficit = Math.max(0, limit - terminalWidth(clipped));
  const markerTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.muted;
  const nameTone = selected ? TUI_ANSI.boldCyan : TUI_ANSI.white;
  return `${bg}${markerTone}${clipped.slice(0, 2)}${TUI_ANSI.fgReset}${TUI_ANSI.muted}${clipped.slice(2, 5)}${TUI_ANSI.fgReset}${nameTone}${clipped.slice(5)}${TUI_ANSI.fgReset}${' '.repeat(deficit)}${TUI_ANSI.reset}`;
}

export function groupStateBadgeParts(
  group: AppsGroupSummary,
  compact = true,
): { readonly text: string; readonly tone: string } {
  const summary = describeAppsGroupState(group, compact);
  switch (summary.severity) {
    case 'bad':
      return { text: summary.text, tone: TUI_ANSI.boldRed };
    case 'warn':
      return { text: summary.text, tone: TUI_ANSI.boldYellow };
    case 'good':
      return { text: summary.text, tone: TUI_ANSI.boldGreen };
    case 'done':
      return { text: summary.text, tone: TUI_ANSI.cyan };
    default:
      return { text: summary.text, tone: TUI_ANSI.dimText };
  }
}

export function stateBadgeParts(
  state: HostAppRow['state'],
  pause?: AppsPauseFact,
  compact = false,
  completedOneshot = false,
): { readonly text: string; readonly glyph: string; readonly tone: string } {
  if (completedOneshot) {
    return { text: '✓ done', glyph: '✓', tone: TUI_ANSI.cyan };
  }
  if (state === 'stopped' && pause) {
    return { text: '❚❚ paused', glyph: '‖', tone: TUI_ANSI.yellow };
  }
  switch (state) {
    case 'running':
      return { text: '● running', glyph: '●', tone: TUI_ANSI.boldGreen };
    case 'scheduled':
      return {
        text: compact ? '◷ sched' : '◷ scheduled',
        glyph: '◷',
        tone: TUI_ANSI.cyan,
      };
    case 'starting':
      return { text: '◐ starting', glyph: '◐', tone: TUI_ANSI.boldYellow };
    case 'degraded':
      return { text: '▲ degraded', glyph: '▲', tone: TUI_ANSI.boldYellow };
    case 'failed':
      return { text: '✖ failed', glyph: '✖', tone: TUI_ANSI.boldRed };
    case 'crash-looping':
      return {
        text: compact ? '✖ crash' : '✖ crash-loop',
        glyph: '✖',
        tone: TUI_ANSI.boldRed,
      };
    case 'stopped':
      return { text: '○ stopped', glyph: '○', tone: TUI_ANSI.dimText };
    case 'missing':
      return { text: '◌ missing', glyph: '◌', tone: TUI_ANSI.yellow };
    case 'retired':
      return { text: '○ retired', glyph: '○', tone: TUI_ANSI.muted };
    case 'unexpected':
      return {
        text: compact ? '! unexp' : '! unexpected',
        glyph: '!',
        tone: TUI_ANSI.red,
      };
    default:
      return { text: '? unknown', glyph: '?', tone: TUI_ANSI.yellow };
  }
}

export function cpuCellTone(row: HostAppRow): string {
  const cpu = measuredRowMetric(row, 'cpuPercent');
  if (cpu === null) return TUI_ANSI.muted;
  if (cpu >= 100) return TUI_ANSI.boldYellow;
  if (cpu >= 50) return TUI_ANSI.yellow;
  return TUI_ANSI.softText;
}

export function memoryCellTone(row: HostAppRow): string {
  const mem = measuredRowMetric(row, 'memoryCurrentBytes');
  if (mem === null) return TUI_ANSI.muted;
  const limit = measuredRowMetric(row, 'memoryLimitBytes');
  if (limit !== null && limit > 0) {
    const ratio = mem / limit;
    if (ratio >= 0.95) return TUI_ANSI.boldRed;
    if (ratio >= 0.8) return TUI_ANSI.boldYellow;
  }
  return TUI_ANSI.softText;
}

export function restartsCellTone(row: HostAppRow): string {
  if (row.restarts === null) return TUI_ANSI.muted;
  if (row.restarts > 0) return TUI_ANSI.boldYellow;
  return TUI_ANSI.muted;
}

export function boxTop(widths: readonly number[], borderTone: string): string {
  return `${borderTone}╭${widths.map((w) => '─'.repeat(w + 2)).join('┬')}╮${TUI_ANSI.reset}`;
}

export function boxMid(widths: readonly number[], borderTone: string): string {
  return `${borderTone}├${widths.map((w) => '─'.repeat(w + 2)).join('┼')}┤${TUI_ANSI.reset}`;
}

export function boxBottom(
  widths: readonly number[],
  borderTone: string,
  footerLabel?: string,
): string {
  const plain = `╰${widths.map((w) => '─'.repeat(w + 2)).join('┴')}╯`;
  if (!footerLabel) return `${borderTone}${plain}${TUI_ANSI.reset}`;
  const totalWidth = terminalWidth(plain);
  const label = ` ${sanitizeTerminalText(footerLabel)} `;
  const labelWidth = terminalWidth(label);
  if (labelWidth + 4 > totalWidth) return `${borderTone}${plain}${TUI_ANSI.reset}`;
  const rightRule = Math.max(0, totalWidth - labelWidth - 3);
  return `${borderTone}╰─${TUI_ANSI.muted}${label}${borderTone}${'─'.repeat(rightRule)}╯${TUI_ANSI.reset}`;
}

export function boxRow(cells: readonly string[], borderTone: string, rowBg = ''): string {
  const bar = `${borderTone}│${TUI_ANSI.reset}`;
  const pad = rowBg ? `${rowBg} ${TUI_ANSI.reset}` : ' ';
  return `${bar}${cells.map((cell) => `${pad}${cell}${pad}`).join(bar)}${bar}`;
}

/** Build a sleek horizontal utilization bar when both current and limit are measured positive values. */
export function formatUsageBar(
  currentBytes: number | null,
  limitBytes: number | null,
  barWidth = 10,
): string | null {
  if (
    currentBytes === null ||
    limitBytes === null ||
    !Number.isFinite(currentBytes) ||
    !Number.isFinite(limitBytes) ||
    limitBytes <= 0
  )
    return null;
  const clamped = Math.max(0, Math.min(1, currentBytes / limitBytes));
  const percent = Math.round((currentBytes / limitBytes) * 100);
  const filled = Math.round(clamped * barWidth);
  const empty = Math.max(0, barWidth - filled);
  const tone =
    percent >= 90
      ? TUI_ANSI.boldRed
      : percent >= 75
        ? TUI_ANSI.boldYellow
        : TUI_ANSI.green;
  return `${TUI_ANSI.muted}[${tone}${'█'.repeat(filled)}${TUI_ANSI.muted}${'░'.repeat(empty)}]${TUI_ANSI.reset} ${tone}${percent}%${TUI_ANSI.reset}`;
}

/** Format measured host telemetry (RAM, load average, disk) fitting cleanly inside `maxWidth`. */
export function formatHostMetricsStrip(
  metrics: AppsHostMetrics | undefined,
  maxWidth?: number,
): string {
  if (!metrics) return '';
  const parts: string[] = [];
  if (
    metrics.memoryUsedBytes !== null &&
    metrics.memoryTotalBytes !== null &&
    metrics.memoryTotalBytes > 0
  ) {
    const pct = Math.round((metrics.memoryUsedBytes / metrics.memoryTotalBytes) * 100);
    const tone =
      pct >= 90 ? TUI_ANSI.boldRed : pct >= 75 ? TUI_ANSI.boldYellow : TUI_ANSI.green;
    parts.push(
      `${TUI_ANSI.muted}RAM${TUI_ANSI.reset} ${tone}${formatTerminalBytes(metrics.memoryUsedBytes)}/${formatTerminalBytes(metrics.memoryTotalBytes)} (${pct}%)${TUI_ANSI.reset}`,
    );
  }
  if (metrics.load1 !== null) {
    const loadTone =
      metrics.cpuCount !== null && metrics.load1 >= metrics.cpuCount
        ? TUI_ANSI.boldYellow
        : TUI_ANSI.softText;
    parts.push(
      `${TUI_ANSI.muted}LOAD${TUI_ANSI.reset} ${loadTone}${metrics.load1.toFixed(2)}${TUI_ANSI.reset}`,
    );
  }
  if (
    metrics.diskUsedBytes !== null &&
    metrics.diskTotalBytes !== null &&
    metrics.diskTotalBytes > 0
  ) {
    const pct = Math.round((metrics.diskUsedBytes / metrics.diskTotalBytes) * 100);
    const diskTone =
      pct >= 90 ? TUI_ANSI.boldRed : pct >= 80 ? TUI_ANSI.boldYellow : TUI_ANSI.softText;
    parts.push(
      `${TUI_ANSI.muted}DISK${TUI_ANSI.reset} ${diskTone}${pct}%${TUI_ANSI.reset}`,
    );
  }
  if (maxWidth === undefined) return parts.join('  ');
  const fitted: string[] = [];
  let used = 0;
  for (const part of parts) {
    const w = terminalWidth(part);
    const sep = fitted.length > 0 ? 2 : 0;
    if (used + sep + w > maxWidth) break;
    fitted.push(part);
    used += sep + w;
  }
  return fitted.join('  ');
}
