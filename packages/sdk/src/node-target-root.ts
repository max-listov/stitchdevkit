import path from 'node:path';

/** The directory a node's files are rooted at when it is not the machine's own `/`. */
export const NODE_ROOT_ENVIRONMENT = 'DEVKIT_NODE_ROOT';

/**
 * Set to `1` by a run that must never touch the machine it runs on (every test run, the gates):
 * resolving the real root `/` then fails instead of reading or writing the node's own state.
 */
export const REFUSE_REAL_NODE_ROOT_ENVIRONMENT = 'DEVKIT_REFUSE_REAL_NODE_ROOT';

/**
 * The root a command works under: the one it was given, else the one the environment names, else the
 * machine's own. The last answer is refused where the run said it must not reach the real node, so a
 * test that forgets to name its root fails where it asks, not after it has written another node's journal.
 * A caller that names `/` itself is not refused: it is computing the machine's paths, not defaulting to them.
 */
export function nodeTargetRoot(input: { targetRoot?: string | undefined } = {}): string {
  const root = path.resolve(input.targetRoot ?? Bun.env[NODE_ROOT_ENVIRONMENT] ?? '/');
  /* A root the caller names is a statement, not a default: computing the machine's own paths is not touching them. */
  if (
    input.targetRoot === undefined &&
    root === '/' &&
    Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1'
  )
    throw new Error(
      `real-node-root-refused: this run was started so that it never touches the machine's own node state; give the command a root (${NODE_ROOT_ENVIRONMENT} or targetRoot) of its own`,
    );
  return root;
}

/** `absolutePath` of the machine as it lies under the node root `targetRoot`. */
export function underNodeRoot(targetRoot: string, absolutePath: string): string {
  return targetRoot === '/' ? absolutePath : path.join(targetRoot, absolutePath.slice(1));
}
