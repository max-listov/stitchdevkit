import { setTimeout as pause } from 'node:timers/promises';
import type { runFiniteCommand } from '../../../src/command.ts';
import { LOG_FOLLOW_CLOSE_MS, LOG_FOLLOW_READ_GAP_MS } from './policy.ts';
import { type LogSource, sameLogSource } from './source.ts';
import { type LogWake, openLogWake } from './wake.ts';

/** One read of a log, as much of it as following needs to know. */
export interface LogPage<Frame> {
  readonly frame: Frame;
  /** Where the next read starts; absent when this page gave no position. */
  readonly cursor?: string;
  readonly lines: number;
  /** There is more to read now, without waiting for the source. */
  readonly more: boolean;
  /** What the page says instead of lines (`truncated`, `gap`); said once until it changes. */
  readonly notice: string | null;
  /** Nothing can follow this page. */
  readonly last: boolean;
  /** Where the log is; absent when the reader could not say, and then nothing can be followed. */
  readonly source?: LogSource;
}

/**
 * Follow one log: the pages its one-shot reader gives, each when the log has something new.
 *
 * The first page is always a frame, also an empty one, because it carries the position a reader
 * continues from. After it a frame is sent only for new lines or for a changed notice. Between
 * two changes nothing is read and nothing is sent.
 */
export async function* followLog<Frame>(input: {
  readonly read: (
    after: string | undefined,
    signal: AbortSignal,
  ) => Promise<LogPage<Frame>>;
  readonly after?: string | undefined;
  readonly signal: AbortSignal;
  readonly closeMs?: number;
  readonly readGapMs?: number;
  readonly command?: typeof runFiniteCommand;
}): AsyncGenerator<Frame> {
  const closing = new AbortController();
  const signal = AbortSignal.any([input.signal, closing.signal]);
  const timer = setTimeout(() => closing.abort(), input.closeMs ?? LOG_FOLLOW_CLOSE_MS);
  let followed: { source: LogSource; wake: LogWake } | null = null;
  const release = async () => {
    const { wake } = followed ?? {};
    followed = null;
    await wake?.close();
  };
  const onAbort = () => void release();
  signal.addEventListener('abort', onAbort, { once: true });
  let after = input.after;
  let said: string | null | undefined;
  try {
    while (!signal.aborted) {
      const readAt = Date.now();
      const page = await input.read(after, signal);
      after = page.cursor ?? after;
      const opening = said === undefined;
      const changed = page.notice !== null && page.notice !== said;
      said = page.notice;
      if (opening || changed || page.lines > 0) yield page.frame;
      if (page.last || page.source === undefined) return;
      if (signal.aborted) return;
      if (followed === null || !sameLogSource(followed.source, page.source)) {
        await release();
        followed = {
          source: page.source,
          wake: await openLogWake(page.source, readAt, input.command),
        };
        if (signal.aborted) return;
      }
      if (!page.more) await followed.wake.next();
      const early = readAt + (input.readGapMs ?? LOG_FOLLOW_READ_GAP_MS) - Date.now();
      if (early > 0) await pause(early, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    await release();
  }
}
