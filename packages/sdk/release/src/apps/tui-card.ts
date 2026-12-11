import {
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import type { AppsReleaseEntry } from './console-releases.ts';
import { formatRelativeAge } from './presenters.ts';
import { clipPlain, formatDurationPrecise, padStyled, TUI_ANSI } from './tui-format.ts';

export function cardTopBorder(title: string, width: number, borderTone: string): string {
  const safe = Math.max(4, width);
  const label = ` ${sanitizeTerminalText(title)} `;
  const maxLabel = Math.max(0, safe - 4);
  const clipped = clipPlain(label, maxLabel);
  const fill = Math.max(0, safe - 3 - terminalWidth(clipped));
  return `${borderTone}╭─${TUI_ANSI.boldCyan}${clipped}${borderTone}${'─'.repeat(fill)}╮${TUI_ANSI.reset}`;
}

export function cardDivider(width: number, borderTone: string): string {
  const inner = Math.max(0, width - 2);
  return `${borderTone}├${'─'.repeat(inner)}┤${TUI_ANSI.reset}`;
}

export function cardBottomBorder(
  footer: string | undefined,
  width: number,
  borderTone: string,
): string {
  const safe = Math.max(4, width);
  if (!footer) return `${borderTone}╰${'─'.repeat(safe - 2)}╯${TUI_ANSI.reset}`;
  const label = ` ${sanitizeTerminalText(footer)} `;
  const maxLabel = Math.max(0, safe - 4);
  const clipped = clipPlain(label, maxLabel);
  const fill = Math.max(0, safe - 3 - terminalWidth(clipped));
  return `${borderTone}╰─${TUI_ANSI.muted}${clipped}${borderTone}${'─'.repeat(fill)}╯${TUI_ANSI.reset}`;
}

export function cardContentLine(
  content: string,
  width: number,
  borderTone: string,
): string {
  const inner = Math.max(0, width - 4);
  const fitted = padStyled(content, inner);
  return `${borderTone}│${TUI_ANSI.reset} ${fitted} ${borderTone}│${TUI_ANSI.reset}`;
}

/** Render a cohesive full-width bordered panel for details, logs, failures, help, modals, or stage breakdowns. */
export function renderPanelCard(input: {
  readonly title: string;
  readonly subtitle?: string;
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly offset?: number;
  readonly borderTone?: string;
  readonly footer?: string;
}): string[] {
  const { width, height, title, subtitle, lines } = input;
  const borderTone = input.borderTone ?? TUI_ANSI.border;
  const rawOffset = input.offset ?? 0;
  if (width < 16 || height < 4) {
    const fallback = [...(subtitle ? [subtitle] : []), ...lines];
    const fallbackHeight = Math.max(0, height);
    const maxOffset = Math.max(0, fallback.length - fallbackHeight);
    const clampedOffset = Math.min(Math.max(0, rawOffset), maxOffset);
    return fallback.slice(clampedOffset, clampedOffset + fallbackHeight);
  }
  const hasSub = Boolean(subtitle && height >= 6);
  const bodyHeight = Math.max(0, height - (hasSub ? 4 : 2));
  const maxOffset = Math.max(0, lines.length - bodyHeight);
  const clampedOffset = Math.min(Math.max(0, rawOffset), maxOffset);
  const slice = lines.slice(clampedOffset, clampedOffset + bodyHeight);
  const padded = [
    ...slice,
    ...Array.from({ length: Math.max(0, bodyHeight - slice.length) }, () => ''),
  ];
  return [
    cardTopBorder(title, width, borderTone),
    ...(hasSub && subtitle
      ? [cardContentLine(subtitle, width, borderTone), cardDivider(width, borderTone)]
      : []),
    ...padded.map((line) => cardContentLine(line, width, borderTone)),
    cardBottomBorder(input.footer, width, borderTone),
  ];
}

/** Wrap a deduplicated domain list into up to 2 crisp lines fitting inside `maxWidth`. */
export function formatDomainsLines(
  domains: readonly string[],
  maxWidth: number,
): string[] {
  const limit = Math.max(10, maxWidth);
  const lines: string[] = [];
  let current = '';
  let consumed = 0;
  for (const domain of domains) {
    const candidate = current ? `${current}, ${domain}` : domain;
    if (terminalWidth(candidate) <= limit) {
      current = candidate;
      consumed += 1;
    } else if (lines.length === 0 && current) {
      lines.push(current);
      current = domain;
      consumed += 1;
    } else {
      break;
    }
  }
  const remaining = domains.length - consumed;
  if (current) {
    const suffix = remaining > 0 ? ` +${remaining} more` : '';
    lines.push(clipPlain(`${current}${suffix}`, limit));
  } else if (domains[0]) {
    const suffix = domains.length > 1 ? ` +${domains.length - 1} more` : '';
    lines.push(clipPlain(`${domains[0]}${suffix}`, limit));
  }
  return lines;
}

/** Format a release version transition (`vCurr (← prev) · age · dur`) shared by process & group inspectors. */
export function formatReleaseTransitionSummary(
  entry: AppsReleaseEntry,
  nowMs: number,
): string {
  const ver = entry.version ? `v${entry.version}` : (entry.sha?.slice(0, 7) ?? '—');
  const prev = entry.previousVersion ? ` (← ${entry.previousVersion})` : '';
  const age = formatRelativeAge(entry.startedAt, nowMs);
  const dur =
    entry.durationMs !== null ? ` · ${formatDurationPrecise(entry.durationMs)}` : '';
  return `${ver}${prev} · ${age}${dur}`;
}
