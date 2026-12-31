import type { WorkBackupIndex } from './contract.ts';

type Entry = WorkBackupIndex['snapshots'][number];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The snapshots time leaves: every one of the last day, the last of each day for two weeks, the last of each week
 * for eight. The newest always stays, and so does the newest whole one.
 */
export function keptByTime(snapshots: readonly Entry[], now: Date): Entry[] {
  const newestFirst = snapshots.toSorted((a, b) => (a.at < b.at ? 1 : -1));
  const taken = new Set<string>();
  const kept = newestFirst.filter((entry, position) => {
    const at = Date.parse(entry.at);
    const age = now.getTime() - at;
    const day = Math.floor(at / DAY_MS);
    const slot =
      age <= DAY_MS
        ? entry.id
        : age <= 14 * DAY_MS
          ? `day ${day}`
          : age <= 56 * DAY_MS
            ? `week ${Math.floor(day / 7)}`
            : null;
    if (position !== 0 && (slot === null || taken.has(slot))) return false;
    if (slot !== null) taken.add(slot);
    return true;
  });
  const whole = newestFirst.find((entry) => entry.whole);
  if (whole !== undefined && !kept.includes(whole)) kept.push(whole);
  return kept.toSorted((a, b) => (a.at < b.at ? -1 : 1));
}

/** The index without the snapshots that go, and the contents only they had. */
export function withSnapshots(
  index: WorkBackupIndex,
  snapshots: readonly Entry[],
): WorkBackupIndex {
  const live = new Set(snapshots.flatMap((entry) => entry.packs));
  return {
    ...index,
    snapshots: [...snapshots],
    contents: Object.fromEntries(
      Object.entries(index.contents).filter(([, pack]) => live.has(pack)),
    ),
  };
}
