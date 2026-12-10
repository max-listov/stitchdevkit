import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';

/** `child` is below `parent`, by the two paths as written; neither is resolved. */
export function isStrictlyInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** `candidate` is `target` or one of its ancestors, by the two paths as written. */
export function isSameOrAncestor(candidate: string, target: string): boolean {
  return candidate === target || isStrictlyInside(candidate, target);
}

/**
 * Verify that a runner entrypoint written inside the project root does not leave it through a
 * symlink (on the file itself or on an ancestor directory).
 *
 * The question is whether the path lies about where it is. An entrypoint written outside the
 * project root does not: whether a configuration may name one is the rule of
 * `defineReleaseDeployConfig`, and a configuration built without it (a control-plane runner staged
 * from the package's own files) names its entrypoint in the open.
 */
export async function assertRunnerEntrypointInsideProject(
  projectRoot: string,
  runnerEntrypoint: string,
): Promise<void> {
  if (!isStrictlyInside(path.resolve(projectRoot), path.resolve(runnerEntrypoint)))
    return;
  const status = await lstatOrNull(runnerEntrypoint);
  if (!status) return;
  const realRoot = await realpath(projectRoot);
  let realEntrypoint: string;
  try {
    realEntrypoint = await realpath(runnerEntrypoint);
  } catch (error) {
    if (isMissing(error) && status.isSymbolicLink()) {
      throw new Error(
        `Release runner entrypoint is a broken symbolic link: ${runnerEntrypoint}`,
        { cause: error },
      );
    }
    throw error;
  }
  if (!isStrictlyInside(realRoot, realEntrypoint)) {
    throw new Error(
      `Release runner entrypoint resolves outside the project root: ${runnerEntrypoint}`,
    );
  }
}
