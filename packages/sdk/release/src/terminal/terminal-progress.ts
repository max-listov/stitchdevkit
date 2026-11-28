import {
  clipTerminalText,
  formatTerminalDuration,
  sanitizeTerminalText,
  type TerminalCapabilities,
  terminalColors,
} from './terminal-presentation.ts';

/** Measured elapsed time and an indeterminate activity mark; no fabricated percentage. */
export function createTerminalProgress(input: {
  write: (text: string) => void;
  capabilities: TerminalCapabilities;
  columns?: () => number;
  onError?: (error: unknown) => void;
}) {
  const colors = terminalColors(input.capabilities);
  const terminalEscape = String.fromCharCode(27);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: { label: string; started: number } | undefined;
  let frame = 0;
  let closed = false;
  const write = (text: string) => {
    if (closed) return;
    try {
      input.write(text);
    } catch (error) {
      clearInterval(timer);
      timer = undefined;
      active = undefined;
      closed = true;
      input.onError?.(error);
    }
  };
  const clear = () => {
    clearInterval(timer);
    timer = undefined;
    if (active && input.capabilities.interactive) write(`\r${terminalEscape}[2K`);
  };
  const draw = () => {
    if (!active || closed) return;
    const elapsed = performance.now() - active.started;
    write(
      `\r${terminalEscape}[2K${clipTerminalText(`${colors.accent}${frames[frame++ % frames.length]}${colors.reset} ${active.label} · ${formatTerminalDuration(elapsed)}`, Math.max(1, (input.columns?.() ?? process.stderr.columns ?? 80) - 1))}`,
    );
  };
  return {
    start: (label: string) => {
      if (closed) return;
      clear();
      if (closed) return;
      active = { label: sanitizeTerminalText(label), started: performance.now() };
      if (input.capabilities.interactive) {
        draw();
        if (!closed) timer = setInterval(draw, 80);
      } else write(`… ${active.label}\n`);
    },
    complete: (label: string) => {
      if (closed) return;
      const elapsed = active ? performance.now() - active.started : undefined;
      clear();
      write(
        `${colors.good}✓${colors.reset} ${sanitizeTerminalText(label)}${elapsed === undefined ? '' : ` · ${formatTerminalDuration(elapsed)}`}\n`,
      );
      active = undefined;
    },
    close: () => {
      if (closed) return;
      clear();
      closed = true;
      active = undefined;
    },
  };
}
