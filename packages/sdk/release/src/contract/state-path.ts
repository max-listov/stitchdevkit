import { z } from 'zod';
import { AbsolutePathSchema, isAbsolutePath } from '../../../src/absolute-path.ts';
import { CanonicalRelativePosixPathSchema, joinPosixPaths } from './paths.ts';

/**
 * A path a process is told in its environment: an existing one of the node (absolute), or one the
 * deployment keeps across releases (relative to its state root, which only the node knows).
 */
export const StatePathSchema = z.union([
  AbsolutePathSchema,
  CanonicalRelativePosixPathSchema,
]);

/** The path a declared state path means for a deployment whose state lies in `stateRoot`. */
function resolveStatePath(stateRoot: string, declared: string): string {
  return isAbsolutePath(declared) ? declared : joinPosixPaths(stateRoot, declared);
}

/** The declared state paths of a process as the process is told them. */
export function resolveStatePaths(
  stateRoot: string,
  declared: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(declared).map(([name, value]) => [
      name,
      resolveStatePath(stateRoot, value),
    ]),
  );
}
