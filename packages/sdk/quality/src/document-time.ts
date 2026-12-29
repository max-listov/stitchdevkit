/*
 * The shapes of time a document may carry, written once.
 *
 * A stamp is read more generously than it is written: the checker accepts an offset with or without
 * its colon because the corpus holds both, and a tool that writes a stamp writes the colon form only.
 * Three files held the same pattern for "a date or a stamp" byte for byte, and a fourth held the reading
 * grammar of a stamp alone.
 */

/** A calendar date: `YYYY-MM-DD`. */
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A moment as a document may state it, to the minute with the offset that places it. */
export const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([+-]\d{2}):?(\d{2})$/;

/** A date, or a stamp that places a moment inside it. */
export const DATE_OR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2} [+-]\d{2}:?\d{2})?$/;

/** What a tool writes: a stamp whose offset carries the colon. */
export const WRITTEN_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}$/;

/** A real calendar day; Date.parse alone also accepts overflowing days. */
function calendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}

/** The instant a stamp places, in epoch milliseconds, or `null` when the text is not a stamp. */
export function stampInstant(value: string): number | null {
  const parts = TIMESTAMP.exec(value.trim());
  if (!parts) return null;
  const day = parts[1];
  const time = parts[2];
  if (
    day === undefined ||
    time === undefined ||
    !calendarDate(day) ||
    Number(time.slice(0, 2)) > 23 ||
    Number(time.slice(3)) > 59
  )
    return null;
  const at = Date.parse(`${parts[1]}T${parts[2]}${parts[3]}:${parts[4]}`);
  return Number.isNaN(at) ? null : at;
}

const HOUR_MS = 3_600_000;
const LOOSE_MOMENT =
  /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(:\d{2})?(?:\.\d+)?(?: ?(Z|[+-]\d{2}:?\d{2}))?)?$/;

/**
 * Between which two instants a written moment lies, for a reader of old documents: a stamp, one with seconds
 * or `Z`, one without its zone, a day alone. What the text leaves out makes the range wider. `null`: no moment.
 */
export function momentRange(value: string): { from: number; to: number } | null {
  const [, day, minute, seconds, zone] = LOOSE_MOMENT.exec(value.trim()) ?? [];
  if (day === undefined || !calendarDate(day)) return null;
  const offset = zone?.replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2') ?? 'Z';
  const at = Date.parse(`${day}T${minute ?? '00:00'}${seconds ?? ':00'}${offset}`);
  if (Number.isNaN(at)) return null;
  const long =
    minute === undefined ? 24 * HOUR_MS : seconds === undefined ? 60_000 : 1_000;
  /* The zones of the world are from +14:00 to -12:00. */
  return zone === undefined
    ? { from: at - 14 * HOUR_MS, to: at + long + 12 * HOUR_MS }
    : { from: at, to: at + long };
}

/** The document grammar and the calendar must both admit a threshold or creation date. */
export function isDocumentTime(value: string): boolean {
  return calendarDate(value) || (TIMESTAMP.test(value) && stampInstant(value) !== null);
}

/**
 * The offset of `zone` at `at` in the written shape (`+07:00`), or why this runtime cannot give one.
 *
 * One reader for every place a zone is judged — the passport schema, the owner file and the stamp
 * itself — because a zone accepted by one of them and refused by another is a declaration that is
 * valid until the moment it is used. A bare `GMT` is the zero offset: some runtimes name UTC that
 * way rather than `GMT+00:00`, and it is still a number.
 */
export function zoneOffset(
  zone: string,
  at: Date,
): { offset: string } | { problem: string } {
  let offsetName: string;
  try {
    offsetName =
      new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' })
        .formatToParts(at)
        .find((part) => part.type === 'timeZoneName')?.value ?? '';
  } catch (error) {
    return { problem: `${zone} is not a zone this runtime can read (${String(error)})` };
  }
  if (offsetName === 'GMT') return { offset: '+00:00' };
  const offset = offsetName.replace('GMT', '');
  return /^[+-]\d{2}:\d{2}$/.test(offset)
    ? { offset }
    : { problem: `${zone} gave no numeric offset (${offsetName || 'nothing'})` };
}

/** Why this runtime cannot write a stamp in `zone`, or `null` when it can. */
export function timeZoneProblem(zone: string, at: Date = new Date()): string | null {
  const read = zoneOffset(zone, at);
  return 'problem' in read ? read.problem : null;
}
