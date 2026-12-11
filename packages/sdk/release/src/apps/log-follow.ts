import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import type { AppsCommandContext } from './command-context.ts';

export async function followAppsLogs(
  context: AppsCommandContext,
  input: {
    target: string;
    lines: number;
    cursor?: string;
    since?: string;
    match?: string;
    json: boolean;
  },
): Promise<number> {
  const operator = await context.operator();
  let cursor = input.cursor;
  let count = 0;
  const cancelled = new AbortController();
  const stop = () => cancelled.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  try {
    while (!cancelled.signal.aborted) {
      const slice = await operator.logSlice(input.target, input.lines, cursor, {
        signal: cancelled.signal,
        timeoutMs: 2_000,
        ...(cursor === undefined && input.since !== undefined
          ? { since: input.since }
          : {}),
        ...(input.match !== undefined ? { match: input.match } : {}),
      });
      if (cancelled.signal.aborted) return 0;
      if (input.json) context.write(`${JSON.stringify(slice)}\n`);
      else if (slice.status === 'ok')
        for (const line of slice.lines) context.write(`${sanitizeTerminalText(line)}\n`);
      else
        context.write(
          `${slice.status}: ${'reason' in slice ? slice.reason : 'cursor-expired'} · rerun logs to reload\n`,
        );
      if (slice.status !== 'ok') return 1;
      cursor = slice.cursor;
      count += 1;
      if (count >= (context.maxRefreshes ?? Number.POSITIVE_INFINITY)) return 0;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          cancelled.signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, context.refreshMs ?? 1_000);
        cancelled.signal.addEventListener('abort', finish, { once: true });
      });
    }
    return 0;
  } catch (error) {
    if (cancelled.signal.aborted) return 0;
    throw error;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
  }
}
