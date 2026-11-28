/**
 * The nginx error log stamps wall-clock time with no offset, in the zone of the host that
 * wrote it. The offset is the one in force at the record's own date, so a window that spans
 * a daylight-saving change places every record correctly except those inside the repeated or
 * skipped hour of the change itself, which may land an hour off.
 */

const MS_PER_SECOND = 1000;
const MS_PER_HOUR = 3_600_000;

interface Zone {
  format: Intl.DateTimeFormat;
  /** Offset by hour of the instant, so a million records cost a few thousand formatter calls. */
  offsets: Map<number, number>;
}

const zones = new Map<string, Zone>();

function zoneOf(name: string): Zone {
  const known = zones.get(name);
  if (known) return known;
  const zone: Zone = {
    format: new Intl.DateTimeFormat('en-US', {
      timeZone: name,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    }),
    offsets: new Map(),
  };
  zones.set(name, zone);
  return zone;
}

export function isTimeZone(name: string): boolean {
  // tolerates: a name that is not a time zone; this predicate answers false for it.
  try {
    zoneOf(name);
    return true;
  } catch {
    return false;
  }
}

/** The zone's offset from UTC at an instant, in milliseconds. */
function offsetAt(zone: Zone, instant: number): number {
  const hour = Math.floor(instant / MS_PER_HOUR);
  const cached = zone.offsets.get(hour);
  if (cached !== undefined) return cached;
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(
      zone.format.formatToParts(instant).find((entry) => entry.type === type)?.value,
    );
  const wallClock = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  );
  const offset = wallClock - Math.floor(instant / MS_PER_SECOND) * MS_PER_SECOND;
  zone.offsets.set(hour, offset);
  return offset;
}

/** The instant a wall clock showed in a zone, given as milliseconds as if that wall clock were UTC. */
export function wallClockToInstant(zoneName: string, wallClockAsUtc: number): number {
  const zone = zoneOf(zoneName);
  const guess = wallClockAsUtc - offsetAt(zone, wallClockAsUtc);
  return wallClockAsUtc - offsetAt(zone, guess);
}
