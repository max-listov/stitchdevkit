/** Target-owned start times, normalized without decoding opaque identity keys. */
export function startedAtFromEpochMs(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function startedAtFromEpochSeconds(value: string): string | null {
  return startedAtFromEpochMs(Number(value) * 1_000);
}

export function startedAtFromTimestamp(value: string | undefined): string | null {
  return value === undefined ? null : startedAtFromEpochMs(Date.parse(value));
}
