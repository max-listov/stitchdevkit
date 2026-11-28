import { causeTree } from './cause-tree.ts';

/** How many failures one operator line names: the error and the causes beneath it. */
const CAUSE_DEPTH_LIMIT = 4;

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

/** An error and its `cause` chain as one bounded line, for status output read by the node's operator. */
export function describeFailure(error: unknown): string {
  const descriptions: string[] = [];
  for (const description of failureDescriptions(error, CAUSE_DEPTH_LIMIT - 1)) {
    descriptions.push(description);
    if (descriptions.join(' <- ').length >= FAILURE_TEXT_MAX_LENGTH) break;
  }
  return descriptions.join(' <- ').slice(0, FAILURE_TEXT_MAX_LENGTH);
}
