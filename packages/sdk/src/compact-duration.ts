const WHOLE_PATTERN = /^(?:\d+(?:ms|s|m|h|d))+$/u;
const PART_PATTERN = /(\d+)(ms|s|m|h|d)/gu;
const UNIT_MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** The milliseconds of a duration like `90s`, `2h` or `1h30m`; `null` when it is not one, is nothing or passes `maxMs`. */
export function parseCompactDurationMs(raw: string, maxMs: number): number | null {
  if (!WHOLE_PATTERN.test(raw)) return null;
  let totalMs = 0;
  for (const part of raw.matchAll(PART_PATTERN)) {
    const amount = Number(part[1]);
    const unit = part[2];
    const multiplier = unit === undefined ? undefined : UNIT_MS[unit];
    if (!Number.isSafeInteger(amount) || amount <= 0 || multiplier === undefined)
      return null;
    totalMs += amount * multiplier;
    if (!Number.isSafeInteger(totalMs) || totalMs > maxMs) return null;
  }
  return totalMs > 0 ? totalMs : null;
}
