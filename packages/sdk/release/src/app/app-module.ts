import { loadOnDemand } from '../../../src/load-on-demand.ts';
import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import type { ReleaseDeclarationOptions } from './expand-declaration.ts';

/**
 * A loaded declaration module as the release commands read it: a short declaration
 * (`export default defineApp(...)`) becomes the managed application, or the site of files, it stands
 * for, derived from the repository it sits in; any other module is passed through as it is. A module that exports a
 * short declaration beside a lower-level one is refused: one project, one declaration.
 * `runReleaseProjectCommand` expands here, so the runner DevKit generates for the node, which imports
 * the declaration module as it is, releases a short declaration exactly as `devkit release` does.
 * The expanded module carries what the expansion read of the repository (`appTree`), so the runner
 * built from it expands on the node from the same answers.
 */
export async function releaseDeclarationOf(
  module: ReleaseProjectDeclaration,
  projectRoot: string,
  options: ReleaseDeclarationOptions = {},
): Promise<ReleaseProjectDeclaration> {
  if (module.default === undefined) return module;
  // load-on-demand: a module without a default export has nothing to expand, and a runner on a node starts for one line of answer.
  const { expandDeclarationModule } = await loadOnDemand(
    () => import('./expand-declaration.ts'),
  );
  return expandDeclarationModule(module, projectRoot, options);
}
