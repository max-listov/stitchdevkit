import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';

/*
 * Which repository a run was in. A project may have several, a small one beside a large one, and a check of
 * the same name takes seconds in one and minutes in the other: together they have no usual time.
 */

const PASSPORT_FILE = '.passport.json';
const PASSPORT_LIMIT_BYTES = 1_048_576;
const RepositorySchema = z.object({
  identity: z.object({ repositoryId: z.string().min(1).max(200) }),
});

/** What the nearest passport above a directory calls its repository, or `null`. */
export async function repositoryAt(directory: string): Promise<string | null> {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    let raw: Uint8Array | null;
    try {
      raw = await orNullWhenAbsent(() =>
        readBoundedRegularBytes(path.join(current, PASSPORT_FILE), PASSPORT_LIMIT_BYTES),
      );
    } catch {
      // tolerates: a passport that cannot be read names no repository, and the run is kept without one.
      return null;
    }
    if (raw !== null) {
      const read = RepositorySchema.safeParse(
        parseJsonOrNull(new TextDecoder().decode(raw)),
      );
      return read.success ? read.data.identity.repositoryId : null;
    }
    if (path.dirname(current) === current) return null;
  }
}

interface OfRepository {
  readonly repository: string | null;
}

/**
 * The runs of each repository. Runs kept before a repository was written down name none: they belong to the
 * only one that is named, and stand apart when there are several.
 */
export function runsByRepository<T extends OfRepository>(runs: readonly T[]): T[][] {
  const groups = Map.groupBy(runs, ({ repository }) => repository);
  const named = groups.size - (groups.has(null) ? 1 : 0);
  return named <= 1 ? (runs.length === 0 ? [] : [[...runs]]) : [...groups.values()];
}

/** The runs a run of this repository is compared with. */
export function runsOfRepository<T extends OfRepository>(
  runs: readonly T[],
  repository: string | null,
): readonly T[] {
  const named = new Set(runs.flatMap((run) => run.repository ?? []));
  if (repository !== null) named.add(repository);
  return named.size <= 1 ? runs : runs.filter((run) => run.repository === repository);
}
