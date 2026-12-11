import {
  type AppsTerminalKey,
  createTerminalKeyDecoder,
  terminalKeyEvent,
} from './terminal-keys.ts';

export function createAppsTerminalSession(input: {
  write: (value: string) => void;
  onKey: (key: AppsTerminalKey) => void;
  onResize: () => void;
  onClose: () => void;
  readKey?: () => string | null;
}) {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const previousRaw = stdin.isRaw;
  const previousFlowing = stdin.readableFlowing;
  let closed = false;
  const decoder = createTerminalKeyDecoder(input.onKey);
  const onData = (bytes: Buffer) => decoder.feed(bytes);
  const onClose = () => input.onClose();
  const onInterrupt = () => input.onClose();
  let keyTimer: ReturnType<typeof setInterval> | undefined;
  const signalNames: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(keyTimer);
    decoder.close();
    stdin.off('data', onData);
    stdin.off('end', onClose);
    stdin.off('close', onClose);
    stdin.off('error', onClose);
    stdout.off('error', onClose);
    stdout.off('resize', input.onResize);
    for (const signal of signalNames) process.off(signal, onInterrupt);
    if (!input.readKey) {
      try {
        if (stdin.isTTY) stdin.setRawMode(Boolean(previousRaw));
      } catch {
        /* tolerates: a closed input device refusing raw-mode restoration; there is no terminal left to restore. */
      }
      if (previousFlowing !== true) stdin.pause();
    }
    try {
      input.write('\u001b[?2004l\u001b[?25h\u001b[?1049l');
    } catch {
      /* tolerates: a terminal that disappeared before its display modes were restored; there is nothing left to restore them on. */
    }
  };
  try {
    if (input.readKey)
      keyTimer = setInterval(() => {
        const key = input.readKey?.();
        if (key) {
          const event = terminalKeyEvent(key);
          if (event) input.onKey(event);
        }
      }, 5);
    else {
      if (stdin.isTTY) stdin.setRawMode(true);
      stdin.resume();
      stdin.on('data', onData);
      stdin.on('end', onClose);
      stdin.on('close', onClose);
      stdin.on('error', onClose);
      stdout.on('error', onClose);
      stdout.on('resize', input.onResize);
      for (const signal of signalNames) process.on(signal, onInterrupt);
    }
    input.write('\u001b[?1049h\u001b[?25l\u001b[?2004h');
  } catch (error) {
    close();
    throw error;
  }
  return {
    draw: (frame: string) => {
      if (closed) return;
      try {
        const lines = frame
          .split('\n')
          .map((line) => `${line}\u001b[K`)
          .join('\n');
        input.write(`\u001b[?2026h\u001b[H${lines}\u001b[J\u001b[?2026l`);
      } catch {
        close();
        input.onClose();
      }
    },
    close,
  };
}
