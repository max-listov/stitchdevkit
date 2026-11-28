import { z } from 'zod';

const TerminalEnvironmentSchema = z.object({
  TERM: z.string().optional(),
  NO_COLOR: z.string().optional(),
});
const terminalEscape = String.fromCharCode(27);
const sgr = new RegExp(`${terminalEscape}\\[[0-9;]*m`, 'g');
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export interface TerminalCapabilities {
  interactive: boolean;
  color: boolean;
}

/** Human console policy; machine output never enters this presentation layer. */
export function terminalCapabilities(
  input: {
    stdinTty?: boolean;
    stdoutTty?: boolean;
    term?: string;
    /** `null` says the terminal has no `NO_COLOR`, whatever this process's environment holds. */
    noColor?: string | null;
  } = {},
): TerminalCapabilities {
  const environment = TerminalEnvironmentSchema.parse(Bun.env);
  const interactive =
    (input.stdinTty ?? Boolean(process.stdin.isTTY)) &&
    (input.stdoutTty ?? Boolean(process.stdout.isTTY)) &&
    (input.term ?? environment.TERM) !== 'dumb' &&
    (input.noColor === undefined
      ? environment.NO_COLOR
      : (input.noColor ?? undefined)) === undefined;
  return { interactive, color: interactive };
}

export function terminalColors(capabilities: TerminalCapabilities) {
  const code = (value: number) =>
    capabilities.color ? `${terminalEscape}[${value}m` : '';
  return {
    accent: code(36),
    muted: code(90),
    good: code(32),
    warn: code(33),
    bad: code(31),
    reset: code(0),
    bold: code(1),
  };
}

/** Escape/control sequences and direction overrides from untrusted human text. */
export function sanitizeTerminalText(text: string): string {
  return Bun.stripANSI(text)
    .replace(
      new RegExp(`${terminalEscape}[PX^_][\\s\\S]*?(?:${terminalEscape}\\\\|$)`, 'g'),
      '',
    )
    .replace(
      new RegExp(
        `${terminalEscape}\\][\\s\\S]*?(?:\\u0007|${terminalEscape}\\\\|$)`,
        'g',
      ),
      '',
    )
    .split('')
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 ||
        (code >= 127 && code <= 159) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
        ? ' '
        : character;
    })
    .join('');
}

export function terminalWidth(text: string): number {
  return Bun.stringWidth(Bun.stripANSI(text));
}

/** Preserve only authored SGR while clipping whole graphemes to terminal cells. */
export function clipTerminalText(text: string, width: number): string {
  const limit = Math.max(0, Math.floor(width));
  if (limit === 0) return '';
  let result = '';
  let cells = 0;
  let offset = 0;
  let styled = false;
  const append = (part: string): boolean => {
    for (const { segment } of segmenter.segment(sanitizeTerminalText(part))) {
      const size = Bun.stringWidth(segment);
      if (cells + size > limit) return false;
      result += segment;
      cells += size;
    }
    return true;
  };
  for (const match of text.matchAll(sgr)) {
    if (!append(text.slice(offset, match.index)))
      return result + (styled ? `${terminalEscape}[0m` : '');
    result += match[0];
    styled = true;
    offset = match.index + match[0].length;
  }
  append(text.slice(offset));
  return result + (styled ? `${terminalEscape}[0m` : '');
}

export function formatTerminalBytes(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let scaled = value / 1024;
  let index = 0;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  return `${scaled.toFixed(scaled < 10 ? 1 : 0)} ${units[index]}`;
}

export function formatTerminalDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return '—';
  const seconds = Math.floor(value / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86400)
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`;
}
