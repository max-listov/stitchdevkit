import { chown, mkdir, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../../../src/index.ts';
import type { ReleaseProject } from '../contract/project.ts';

export function getRuntimeStatePaths(project: ReleaseProject): string[] {
  return [
    ...new Set(project.processes.flatMap((process) => process.runtimeStatePaths)),
  ].sort();
}

/**
 * Which entries inside one output tree are the release's rather than the build's.
 *
 * A declared runtime-state path is replaced by a link whose text contains the
 * release SHA, so its bytes differ between two releases by construction. That
 * makes it not part of the output's identity — and the engine already knew it
 * in one place and not in another: `prepare` cut these paths out of a reused
 * tree and out of its own comparison, while the output hash read the link text
 * and compared it anyway. The two representations could not agree, so a
 * selective release that skipped such a process failed at `activate` every
 * time, on an empty diff, with `Skipped process output differs from its runtime
 * binding`. Measured at a consumer: the only way to release at all was
 * `--force-full`, 391 seconds against about fifteen of actual work.
 *
 * One expression of the rule, taken by everything that hashes an output tree.
 * Strictly inside the output: a declaration naming the whole output as runtime
 * state would hash to an empty tree and have its staged copy removed, which is
 * a silent answer to a declaration that deserves a loud one.
 */
export function omittedRuntimeStatePaths(
  output: string,
  runtimeStatePaths: readonly string[],
): Set<string> {
  return new Set(
    runtimeStatePaths
      .filter((entry) => entry.startsWith(`${output}/`))
      .map((entry) => path.relative(output, entry)),
  );
}

/**
 * Replace framework-owned writable output subtrees with SHA-scoped state links.
 *
 * Build caches are saved first. The sealed release therefore contains a stable
 * symlink while Next/image caches and similar runtime writes land outside the
 * immutable release tree.
 */
export async function materializeRuntimeState(input: {
  project: ReleaseProject;
  releaseRoot: string;
  runtimeStateRoot: string;
  outputs?: readonly string[];
}): Promise<void> {
  const outputs = input.outputs ? new Set(input.outputs) : null;
  const runtimeStatePaths = getRuntimeStatePaths(input.project).filter(
    (runtimeStatePath) =>
      !outputs ||
      [...outputs].some((output) => runtimeStatePath.startsWith(`${output}/`)),
  );
  if (runtimeStatePaths.length === 0) return;

  await rm(input.runtimeStateRoot, { recursive: true, force: true });
  for (const runtimeStatePath of runtimeStatePaths) {
    const releasePath = path.join(input.releaseRoot, runtimeStatePath);
    const statePath = path.join(input.runtimeStateRoot, runtimeStatePath);
    await rm(releasePath, { recursive: true, force: true });
    await mkdirExactMode(statePath, { mode: 0o750, recursive: true });
    const identity = input.project.processes.find((entry) =>
      entry.runtimeStatePaths.includes(runtimeStatePath),
    )?.osIdentity;
    if (identity) await chown(statePath, identity.uid, identity.gid);
    await mkdir(path.dirname(releasePath), { recursive: true });
    const target = path.relative(path.dirname(releasePath), statePath);
    await symlink(target, releasePath, 'dir');
    console.log(`✓ runtime state linked: ${runtimeStatePath}`);
  }
}
