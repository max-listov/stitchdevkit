import { isWithinShortPlace } from './short-place.ts';

interface HeldPlace {
  readonly usualMs: number | null;
  readonly elapsedMs: number;
  readonly shortPlace: boolean;
}

interface Awaited {
  readonly usualMs: number | null;
  readonly short: boolean;
  /** It takes the place of its resource, and none of those that are counted here. */
  readonly resourcePlace?: boolean;
}

/**
 * When each of the places is free, from what works in them. A run of unknown length, or one that
 * has already outlived its usual time, has no honest finish estimate and is treated as unknown
 * instead of freezing a fabricated countdown forever.
 */
function freeAt(held: readonly HeldPlace[], places: number): number[] {
  const ends = held
    .map(({ usualMs, elapsedMs }) =>
      usualMs === null || elapsedMs >= usualMs
        ? Number.POSITIVE_INFINITY
        : usualMs - elapsedMs,
    )
    .sort((left, right) => left - right)
    /* Above the number of places the first to end gives its place to nobody. */
    .slice(Math.max(0, held.length - places));
  return [...ends, ...Array.from({ length: places - ends.length }, () => 0)];
}

/**
 * About how long each waiting run still waits, in the order of the line, if every run takes what it
 * usually takes. `null` where that is not known: a place held by a run of unknown length is counted on
 * by nobody, so a wait that is said is one the known runs alone make true.
 *
 * A run that outlasted the short place holds an ordinary one, as the admission counts it
 * (`shortPlacesOf`); it keeps the short place from the next only while the node is over its number.
 */
export function estimateRunWaits(node: {
  concurrentRuns: number;
  shortPlaces: number;
  holders: readonly HeldPlace[];
  waiters: readonly Awaited[];
}): (number | null)[] {
  const isShort = (held: HeldPlace) =>
    held.shortPlace && isWithinShortPlace(held.elapsedMs);
  const long = node.holders.filter((held) => !isShort(held));
  const above = Math.max(0, long.length - node.concurrentRuns);
  const ordinary = freeAt(long, node.concurrentRuns);
  const beside = freeAt(
    [
      ...node.holders.filter(isShort),
      ...long.filter(({ shortPlace }) => shortPlace).slice(0, above),
    ],
    node.shortPlaces,
  );
  return node.waiters.map(({ usualMs, short, resourcePlace }) => {
    if (resourcePlace) return null;
    const places =
      short && Math.min(...beside) < Math.min(...ordinary) ? beside : ordinary;
    const start = Math.min(...places);
    places[places.indexOf(start)] = start + (usualMs ?? Number.POSITIVE_INFINITY);
    return Number.isFinite(start) ? Math.round(start) : null;
  });
}
