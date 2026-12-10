import { causeTree } from './cause-tree.ts';

/** How many levels of failure one operator line names in full: the error and the causes beneath it. */
const CAUSE_DEPTH_LIMIT = 4;

/**
 * How many failures are walked to find the root: far past any wrapper a stage adds, short of a
 * chain that is a bug of its own. A walk that stops there says so instead of naming a root.
 */
const CAUSE_WALK_LIMIT = 10_000;

/** The longest line a failure is described by, so a chatty command cannot bloat a receipt. */
export const FAILURE_TEXT_MAX_LENGTH = 2_048;

/**
 * A thrown or attached value that is not an `Error` is read as data, not as `[object Object]`.
 * An object with no data to show is read as before, so one that cannot be printed says so.
 */
function describeValue(value: unknown): string {
  if (typeof value !== 'object' || value === null) return String(value);
  const data = JSON.stringify(value);
  return data === undefined || data === '{}' ? String(value) : data;
}

/** Formatting never replaces a failure, even when its values or getters cannot be read. */
export function* failureDescriptions(
  error: unknown,
  maxDepth: number,
  options: { omitEmpty?: boolean } = {},
): Generator<string> {
  try {
    for (const value of causeTree(error, maxDepth)) {
      if (options.omitEmpty && value == null) continue;
      try {
        const description =
          value instanceof Error ? String(value.message) : describeValue(value);
        if (!options.omitEmpty || description.trim()) yield description;
      } catch {
        yield 'Failure detail unavailable';
      }
    }
  } catch {
    yield 'Failure cause traversal unavailable';
  }
}

/**
 * The failures one line names: every value of the first {@link CAUSE_DEPTH_LIMIT} levels, then,
 * when the tree goes deeper, how many it passes over and the deepest one, which is the root cause a
 * stage wrapper buries (`ECONNREFUSED` under three layers of "lookup failed").
 */
function namedFailures(error: unknown): string[] {
  const shallow = [...failureDescriptions(error, CAUSE_DEPTH_LIMIT - 1)];
  const all: string[] = [];
  let stopped = false;
  for (const description of failureDescriptions(error, Number.POSITIVE_INFINITY)) {
    if (all.length === CAUSE_WALK_LIMIT) {
      stopped = true;
      break;
    }
    all.push(description);
  }
  const passed = all.length - shallow.length;
  if (passed <= 1)
    return passed === 1 ? [...shallow, all[all.length - 1] ?? ''] : shallow;
  return [
    ...shallow,
    stopped
      ? `(more than ${passed - 1} deeper causes not shown: the walk stopped after ${CAUSE_WALK_LIMIT})`
      : `(${passed - 1} deeper causes not shown)`,
    all[all.length - 1] ?? '',
  ];
}

/**
 * An error and its `cause` chain as one bounded line, for status output read by the node's
 * operator. A chain deeper than the line shows keeps its root and says how much it left out.
 */
export function describeFailure(error: unknown): string {
  const named = namedFailures(error);
  const root = named.length > 1 ? (named[named.length - 1] ?? '') : '';
  const line = named.join(' <- ');
  if (line.length <= FAILURE_TEXT_MAX_LENGTH) return line;
  /* Too long: the root keeps its place at the end, and the cut is said. */
  const tail = ` <- … <- ${root}`.slice(0, FAILURE_TEXT_MAX_LENGTH / 2);
  return `${line.slice(0, FAILURE_TEXT_MAX_LENGTH - tail.length)}${tail}`;
}
