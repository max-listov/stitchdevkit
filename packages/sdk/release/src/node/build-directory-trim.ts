import { rm } from 'node:fs/promises';
import type { EntryWriteAge, EntryWriteAgeOptions } from './build-directory-age.ts';

const GIB = 1024 ** 3;
/** Removed or skipped entries named inline in one quota report line. */
const NAMED_QUOTA_ENTRIES = 8;
const MEASURE_TIMEOUT_MS = 120_000;
/**
 * An entry written this recently is the product of a build that just finished, the run's own or a
 * neighbour's, and a quota never removes it: the run that measured a directory over its quota is
 * usually the one that filled it.
 */
export const FRESH_BUILD_ENTRY_MS = 30 * 60_000;

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;

function formatNamedEntries(names: readonly string[]): string {
  if (names.length <= NAMED_QUOTA_ENTRIES) return names.join(', ');
  const shown = names.slice(0, NAMED_QUOTA_ENTRIES).join(', ');
  return `${shown}, +${names.length - NAMED_QUOTA_ENTRIES} more`;
}

function entries(count: number): string {
  return `entr${count === 1 ? 'y' : 'ies'}`;
}

/** Why a directory still over its quota was left so, or `null` when nothing kept it. */
function keptReason(input: {
  unreadable: readonly string[];
  fresh: readonly string[];
  busyProject: string | null;
}): string | null {
  const reasons = [
    ...(input.busyProject === null
      ? []
      : [`another run of ${input.busyProject} took a place while it was trimmed`]),
    ...(input.fresh.length === 0
      ? []
      : [
          `${input.fresh.length} ${entries(input.fresh.length)} written in the last ${FRESH_BUILD_ENTRY_MS / 60_000} min kept (${formatNamedEntries(input.fresh)})`,
        ]),
    ...(input.unreadable.length === 0
      ? []
      : [
          `${input.unreadable.length} ${entries(input.unreadable.length)} could not be read (${formatNamedEntries(input.unreadable)})`,
        ]),
  ];
  return reasons.length === 0 ? null : reasons.join(', ');
}

/**
 * Trim one over-quota build directory by removing entries whose subtrees were written longest ago.
 *
 * Fails closed for the directory if any entry scan exceeds the time budget (never evicts measured
 * fresh entries when older large entries went unscanned), skips unreadable entries without deleting
 * them, never removes an entry written after `freshAfterMs`, asks `busy` again before each removal,
 * subtracts concurrently vanished entries from the running size, and names removed entries and
 * whatever kept the directory over its quota.
 */
export async function trimBuildDirectory(input: {
  directory: string;
  entries: readonly { name: string; entry: string }[];
  sizes: ReadonlyMap<string, number>;
  sizeBytes: number;
  quotaBytes: number;
  project: string;
  /** Whether another run of `project` holds a place now. */
  busy: () => Promise<boolean>;
  /** Wall time in epoch milliseconds after which a write makes an entry fresh. */
  freshAfterMs: number;
  report: (line: string) => void;
  entryWriteAge: (
    entry: string,
    options?: EntryWriteAgeOptions,
  ) => Promise<EntryWriteAge>;
  clock: () => number;
}): Promise<number> {
  const before = input.sizeBytes;
  let sizeBytes = input.sizeBytes;
  const deadlineMs = input.clock() + MEASURE_TIMEOUT_MS;
  const byAge: { entry: string; name: string; writtenMs: number }[] = [];
  const unreadable: string[] = [];
  const fresh: string[] = [];

  for (const { name, entry } of input.entries) {
    const entryKib = input.sizes.get(entry);
    if (entryKib === undefined || entryKib <= 0) continue;
    const age = await input.entryWriteAge(entry, { deadlineMs, clock: input.clock });
    if (age.status === 'budget-exceeded') {
      const remaining = Math.max(0, sizeBytes);
      input.report(
        `→ build directory ${input.directory} holds ${gib(remaining)} of ${gib(input.quotaBytes)}; left as it is, scanning entry ages exceeded its time budget`,
      );
      return remaining;
    }
    if (age.status === 'absent') {
      sizeBytes -= entryKib * 1024;
      if (sizeBytes <= input.quotaBytes) return Math.max(0, sizeBytes);
      continue;
    }
    if (age.status === 'unreadable') {
      unreadable.push(name);
      continue;
    }
    if (age.writtenMs > input.freshAfterMs) fresh.push(name);
    else byAge.push({ entry, name, writtenMs: age.writtenMs });
  }

  byAge.sort(
    (left, right) =>
      left.writtenMs - right.writtenMs || left.name.localeCompare(right.name),
  );
  unreadable.sort((left, right) => left.localeCompare(right));
  fresh.sort((left, right) => left.localeCompare(right));

  const removed: string[] = [];
  let busyProject: string | null = null;
  for (const { entry, name } of byAge) {
    if (sizeBytes <= input.quotaBytes) break;
    if (await input.busy()) {
      busyProject = input.project;
      break;
    }
    await rm(entry, { recursive: true, force: true });
    sizeBytes -= (input.sizes.get(entry) ?? 0) * 1024;
    removed.push(name);
  }

  const remaining = Math.max(0, sizeBytes);
  const over = remaining > input.quotaBytes;
  if (removed.length > 0) {
    /* The unreadable entries are named once, beside what was removed. */
    const kept = over ? keptReason({ unreadable: [], fresh, busyProject }) : null;
    const unreadNote =
      unreadable.length > 0
        ? `, left ${unreadable.length} unreadable ${entries(unreadable.length)} untouched (${formatNamedEntries(unreadable)})`
        : '';
    const overNote = over && kept !== null ? `; still over its quota: ${kept}` : '';
    input.report(
      `→ build directory ${input.directory} held ${gib(before)} of ${gib(input.quotaBytes)}: removed its ${removed.length} oldest ${entries(removed.length)} (${formatNamedEntries(removed)})${unreadNote}, ${gib(remaining)} left${overNote}`,
    );
  } else if (over) {
    const kept = keptReason({ unreadable, fresh, busyProject });
    input.report(
      `→ build directory ${input.directory} holds ${gib(remaining)} of ${gib(input.quotaBytes)}; left as it is, ${kept ?? 'no entries could be aged for removal'}`,
    );
  }
  return remaining;
}
