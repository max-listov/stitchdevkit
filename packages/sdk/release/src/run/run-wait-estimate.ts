interface HeldPlace {
  readonly usualMs: number | null;
  readonly elapsedMs: number;
  readonly shortPlace: boolean;
}

interface Awaited {
  readonly usualMs: number | null;
  readonly short: boolean;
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
 */
export function estimateRunWaits(node: {
  concurrentRuns: number;
  shortPlaces: number;
  holders: readonly HeldPlace[];
  waiters: readonly Awaited[];
}): (number | null)[] {
  const ordinary = freeAt(
    node.holders.filter(({ shortPlace }) => !shortPlace),
    node.concurrentRuns,
  );
  const beside = freeAt(
    node.holders.filter(({ shortPlace }) => shortPlace),
    node.shortPlaces,
  );
  return node.waiters.map(({ usualMs, short }) => {
    const places =
      short && Math.min(...beside) < Math.min(...ordinary) ? beside : ordinary;
    const start = Math.min(...places);
    places[places.indexOf(start)] = start + (usualMs ?? Number.POSITIVE_INFINITY);
    return Number.isFinite(start) ? Math.round(start) : null;
  });
}
