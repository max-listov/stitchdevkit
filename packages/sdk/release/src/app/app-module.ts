import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import {
  type AppTreeSnapshot,
  liveAppTree,
  recordingAppTree,
  replayedAppTree,
} from './app-tree.ts';
import { AppDeclarationSchema } from './define-app.ts';
import { type ExpandAppOptions, expandApp } from './expand-app.ts';
import { expandSite, isSiteOnly } from './expand-site.ts';

interface ReleaseDeclarationOptions {
  readonly environment?: string;
  /**
   * The tree the declaration was expanded from when its runner was built: a runner on a node,
   * which holds the runner and not the repository, expands from it.
   */
  readonly appTree?: AppTreeSnapshot;
}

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
  const parsed = AppDeclarationSchema.safeParse(module.default);
  if (!parsed.success) {
    if (
      module.managedApplicationRelease ||
      module.staticSiteRelease ||
      module.releaseDeployConfig
    )
      return module;
    throw new Error(
      `app-declaration-invalid: the default export is not a defineApp declaration: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  if (
    module.managedApplicationRelease ||
    module.staticSiteRelease ||
    module.releaseDeployConfig
  )
    throw new Error(
      'app-declaration-twice: the module exports defineApp as its default and a lower-level release beside it; one project has one declaration, keep one of them',
    );
  /* The expanded module no longer carries the short form, so expanding it again changes nothing. */
  const { default: _short, ...rest } = module;
  const environment =
    options.environment !== undefined ? { environment: options.environment } : {};
  const app = parsed.data;
  const expanded = async (from: ExpandAppOptions) =>
    isSiteOnly(app)
      ? { staticSiteRelease: await expandSite(app, projectRoot, from) }
      : { managedApplicationRelease: await expandApp(app, projectRoot, from) };
  if (options.appTree !== undefined)
    return {
      ...rest,
      ...(await expanded({
        ...environment,
        tree: replayedAppTree(options.appTree, projectRoot),
      })),
      appTree: options.appTree,
    };
  const tree = recordingAppTree(liveAppTree(projectRoot));
  return {
    ...rest,
    ...(await expanded({ ...environment, tree })),
    appTree: tree.snapshot(),
  };
}
