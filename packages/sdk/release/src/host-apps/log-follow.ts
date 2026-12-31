import { followLog, type LogPage } from '../log-follow/follower.ts';
import type { LogSource } from '../log-follow/source.ts';
import type { HostAppsLogSlice } from './contract-events.ts';
import type { HostAppsLogQueryOptions } from './log-query.ts';

type ReadLogSlice = (
  target: string,
  lines: number,
  cursor: string | undefined,
  options: HostAppsLogQueryOptions,
) => Promise<HostAppsLogSlice>;

/**
 * The slices of `logSlice`, each when the application writes.
 *
 * Whose log it is stays checked by the reader itself: a release that replaces the target wakes the
 * reader as a line does, and the reader answers `gap`. A gap, an expired cursor and an unavailable
 * target are last, because each of them asks for a new reading without a cursor.
 */
export function followHostAppsLog(input: {
  readonly logSlice: ReadLogSlice;
  readonly target: string;
  readonly lines: number;
  readonly cursor?: string | undefined;
  readonly signal: AbortSignal;
}): AsyncGenerator<HostAppsLogSlice> {
  return followLog({
    after: input.cursor,
    signal: input.signal,
    read: async (after, signal) => {
      let source: LogSource | undefined;
      const read = () =>
        input.logSlice(input.target, input.lines, after, {
          signal,
          onSource: (found) => {
            source = found;
          },
        });
      let slice = await read();
      /* A release was being written while the slice was read; the next reading sees it whole. */
      for (let again = 0; again < 3 && caughtMidRelease(slice); again += 1)
        slice = await read();
      return hostAppsLogPage(slice, input.lines, source);
    },
  });
}

const caughtMidRelease = (slice: HostAppsLogSlice): boolean =>
  slice.status === 'unavailable' && slice.reason === 'catalog-changed';

function hostAppsLogPage(
  slice: HostAppsLogSlice,
  asked: number,
  source: LogSource | undefined,
): LogPage<HostAppsLogSlice> {
  const found = source === undefined ? {} : { source };
  if (slice.status === 'ok')
    return {
      frame: slice,
      cursor: slice.cursor,
      lines: slice.lines.length,
      more: slice.lines.length >= asked,
      notice: null,
      last: false,
      ...found,
    };
  return {
    frame: slice,
    lines: 0,
    more: false,
    notice: 'reason' in slice ? `${slice.status}: ${slice.reason}` : slice.status,
    last: true,
    ...found,
  };
}
