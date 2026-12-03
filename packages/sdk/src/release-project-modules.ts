import path from 'node:path';
import { fileState } from './doctor-schema.ts';

/**
 * The release runner's canonical path: the runner file a project keeps, and the path the runner
 * `devkit-release` generates from the declaration takes, so the artifact root and the release
 * control plane are the same for both.
 */
export const RELEASE_RUNNER_PATH = 'scripts/release/runner.ts';

/** The module a consumer's release project is declared in, when it is the first form. */
export const PROJECT_CONFIG_MODULE = 'scripts/release/project-config.ts';

/**
 * Where a consumer the engine releases keeps its release project, in the order they are looked
 * for: the module that exports `releaseProject`, and the declaration of a managed application,
 * whose project is `managedApplicationRelease.project`, of a site of files, whose project is
 * `staticSiteRelease.project` (or `releaseDeployConfig.project` when the declaration exports a
 * whole deploy configuration). A consumer holds one of them. The doctor reads the project from it,
 * and `devkit-release` generates the runner from it.
 */
export const RELEASE_PROJECT_MODULES: readonly string[] = [
  PROJECT_CONFIG_MODULE,
  'scripts/release/declaration.ts',
];

/**
 * The release project module a consumer holds, relative to its root, or `null` when it holds none.
 * The first that is there is the one: a module that does not declare what is asked of it is refused
 * by name rather than passed over for the next.
 */
export async function releaseProjectModule(root: string): Promise<string | null> {
  for (const module of RELEASE_PROJECT_MODULES)
    if ((await fileState(path.join(root, module))).status !== 'absent') return module;
  return null;
}
