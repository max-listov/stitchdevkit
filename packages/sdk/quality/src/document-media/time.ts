/**
 * The moment of a video or a sound an address names, by the temporal dimension of Media Fragments
 * URI 1.0: `#t=5`, `#t=5,8`, `#t=,8`, `#t=00:05`. A player given the same address does the same.
 */

/** Seconds from the start of the file; `end` is `null` when the address names no end. */
export interface DocumentMediaTime {
  readonly start: number;
  readonly end: number | null;
}

export type DocumentMediaTimeReading =
  | { readonly state: 'absent' }
  | { readonly state: 'read'; readonly time: DocumentMediaTime }
  | { readonly state: 'refused'; readonly message: string };

const CLOCK = /^(?:(\d+):)?([0-5]\d):([0-5]\d(?:\.\d*)?)$/;
const SECONDS = /^\d+(?:\.\d*)?$/;
const FORMS = 'write #t=5, #t=5,8 or #t=00:05';

function secondsOf(written: string): number | null {
  if (SECONDS.test(written)) return Number(written);
  const clock = CLOCK.exec(written);
  if (clock === null) return null;
  return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
}

/** What the fragment gives for `t`; of several the last one counts, as the standard says. */
function writtenTime(address: string): string | null {
  const hash = address.indexOf('#');
  if (hash === -1) return null;
  const given = address
    .slice(hash + 1)
    .split('&')
    .filter((pair) => pair.startsWith('t='))
    .at(-1);
  return given === undefined ? null : given.slice(2);
}

/** Reads the time of a media address. An address without `#t=` is `absent`, not refused. */
export function documentMediaTime(address: string): DocumentMediaTimeReading {
  const written = writtenTime(address);
  if (written === null) return { state: 'absent' };
  const unreadable = {
    state: 'refused',
    message: `Time #t=${written.slice(0, 40)} cannot be read; ${FORMS}`,
  } as const;
  const [from = '', to, ...more] = written
    .replace(/%2C/gi, ',')
    .replace(/%3A/gi, ':')
    .replace(/^npt:/, '')
    .split(',');
  const start = from === '' && to !== undefined ? 0 : secondsOf(from);
  const end = to === undefined ? null : secondsOf(to);
  if (start === null || more.length > 0 || (to !== undefined && end === null))
    return unreadable;
  if (end !== null && end <= start)
    return {
      state: 'refused',
      message: `Range #t=${written.slice(0, 40)} ends no later than it starts`,
    };
  return { state: 'read', time: { start, end } };
}
