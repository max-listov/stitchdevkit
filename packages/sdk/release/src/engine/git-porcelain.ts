import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';

/** One record of `git status --porcelain -z`: its two status columns and its path, unquoted. */
export interface PorcelainRecord {
  /** The two columns as git writes them: `??` untracked, `!!` ignored, ` M` modified, … */
  readonly status: string;
  readonly path: string;
}

/**
 * The records of `git status --porcelain -z`, read without the quoting the line form applies.
 *
 * Without `-z` git puts a path with a space, a quote or a non-ASCII byte in C-style quotes,
 * and a reader that compares the path with a name it knows no longer finds it. With `-z` each
 * record is `XY <path>`, NUL-terminated, and a rename or copy is followed by one more record
 * holding its origin, which is not a change of its own and is skipped.
 */
export function readPorcelainRecords(listing: string): PorcelainRecord[] {
  const records: PorcelainRecord[] = [];
  const fields = listing.split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? '';
    if (field.length < 4) continue;
    const status = field.slice(0, 2);
    records.push({ status, path: field.slice(3) });
    if (status[0] === 'R' || status[0] === 'C') index += 1;
  }
  return records;
}

/** A record as one line, the way a refusal names it. */
export function porcelainLine(record: PorcelainRecord): string {
  return `${record.status} ${record.path}`;
}

/**
 * The status of a release root as records: untracked files one by one and, with `ignored`, the
 * ignored entries git matched, a matched directory as one entry ending in `/` (`--ignored=matching`
 * does not descend into it). A failed status throws: no caller may read a refused listing as a
 * clean tree.
 */
export async function readReleaseStatus(
  root: string,
  options: { ignored: boolean },
): Promise<PorcelainRecord[]> {
  const status = await readReleaseStatusAnswer(root, options);
  if (status.exitCode !== 0)
    throw new Error(`git status failed (${status.exitCode}) in ${root}`);
  return status.records;
}

/** The same listing, with a failed status as an answer the caller judges rather than a throw. */
export async function readReleaseStatusAnswer(
  root: string,
  options: { ignored: boolean },
): Promise<{ exitCode: number; records: PorcelainRecord[] }> {
  const status = await runStageCommand({
    command: 'git',
    args: [
      'status',
      '--porcelain',
      '-z',
      '--untracked-files=all',
      ...(options.ignored ? ['--ignored=matching'] : []),
    ],
    cwd: root,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: {
      capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES, trim: false },
      exit: 'judge',
    },
  });
  return {
    exitCode: status.exitCode,
    records: status.exitCode === 0 ? readPorcelainRecords(status.stdout) : [],
  };
}
