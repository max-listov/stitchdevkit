import path from 'node:path';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../process/process-binding.ts';

export function belongsToReleaseRoot(candidate: string, releaseRoot: string): boolean {
  return candidate === releaseRoot || candidate.startsWith(`${releaseRoot}${path.sep}`);
}

/**
 * Both paths arrive already resolved through realpath, so a process launched
 * with paths built from the `current` symlink resolves to whichever release
 * that symlink pointed at when it started — which is exactly how a definition
 * that composes paths from `current` instead of the release root ends up bound
 * to a different release than the one being activated. The resolved path is
 * therefore part of the failure: without it the report says a binding is wrong
 * but not which release it actually points at.
 */
export function assertBindingPaths(input: {
  name: string;
  cwd: string;
  executable: string;
  releaseRoot: string;
}): void {
  const remedy =
    'build process paths from the release root the runtime receives, not from the current symlink';
  if (!belongsToReleaseRoot(input.cwd, input.releaseRoot)) {
    throw new Error(
      `Process cwd is outside its binding: ${input.name} resolved to ${input.cwd}, expected a path inside ${input.releaseRoot}; ${remedy}`,
    );
  }
  if (!belongsToReleaseRoot(input.executable, input.releaseRoot)) {
    throw new Error(
      `Process executable is outside its binding: ${input.name} resolved to ${input.executable}, expected a path inside ${input.releaseRoot}; ${remedy}`,
    );
  }
}

/**
 * A refusal that compares two values says both of them.
 *
 * `Process binding mismatch: <name>` is true and unusable: the reader cannot
 * tell whether the supervisor is still serving the previous release, whether it
 * came up under a different root, or whether the readback raced the restart —
 * and those have different next moves. The comparison is right here at the
 * moment of the throw, so it costs a sentence to carry it out.
 */
export function assertSnapshotBinding(
  name: string,
  value: ReleaseProcessSnapshot | undefined,
  binding: ReleaseProcessBinding,
): void {
  if (value?.status !== 'online') {
    throw new Error(
      `Process is not healthy: ${name} observed ${value?.status ?? 'no snapshot'}, expected online`,
    );
  }
  const differences: string[] = [];
  if (value.releaseSha !== binding.sha) {
    differences.push(`release ${value.releaseSha ?? 'unknown'}, expected ${binding.sha}`);
  }
  if (value.releaseRoot !== binding.releaseRoot) {
    differences.push(
      `root ${value.releaseRoot ?? 'unknown'}, expected ${binding.releaseRoot}`,
    );
  }
  if (differences.length > 0) {
    throw new Error(
      `Process binding mismatch: ${name} observed ${differences.join('; ')}`,
    );
  }
}
