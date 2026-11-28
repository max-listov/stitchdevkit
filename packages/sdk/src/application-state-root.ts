import path from 'node:path';

/**
 * The one root an application keeps its state under: logs, spools, queues, local files.
 *
 * Who sets it, and to what:
 * - a release, for the processes it starts: the deployment's state directory;
 * - a release, for the gates it runs on a candidate: a directory of that candidate's own, outside
 *   both the tree and the deployment's state;
 * - `devkit-verify --gate`, for the gate commands it runs: a directory of the run's own,
 *   removed after it, unless the caller already set one;
 * - nobody else: a development stand or a bare `bun test` names its own place (`development`).
 *
 * Each project used to name this itself: one read `<APP>_RUNTIME_LOG_DIR` and fell back to
 * `<cwd>/logs`, another a `RUNTIME_DATA_ROOT`, a third wrote a production path into its code.
 * The fallback put a test spool into a release candidate, where it was refused as declared state
 * the release could not ship.
 */
export const RELEASE_STATE_ROOT_ENV = 'DEVKIT_RELEASE_STATE_ROOT';

/**
 * The application's state root: the one the release or the gate set, else the `development`
 * place the caller names. With neither, it refuses by name instead of guessing a directory: a
 * guess is how state lands in a source tree.
 */
export function applicationStateRoot(
  input: {
    /** Where a run outside a release and outside a gate keeps its state, e.g. an ignored `.state`. */
    development?: string;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): string {
  const value = (input.environment ?? Bun.env)[RELEASE_STATE_ROOT_ENV];
  if (value !== undefined) {
    if (!path.isAbsolute(value) || /[\0\r\n]/.test(value))
      throw new Error(
        `application-state-root-invalid: ${RELEASE_STATE_ROOT_ENV} must be an absolute path, not ${JSON.stringify(value)}`,
      );
    return value;
  }
  if (input.development !== undefined) return path.resolve(input.development);
  throw new Error(
    `application-state-root-missing: ${RELEASE_STATE_ROOT_ENV} is not set. A release sets it for the processes it starts and for the gates it runs on a candidate, and devkit-verify --gate for the gate commands it runs; anywhere else, name the place with applicationStateRoot({ development: '<directory>' })`,
  );
}
