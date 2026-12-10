import type { ReleaseProjectDeclaration } from '../release/project-declaration.ts';
import { AppDeclarationSchema } from './define-app.ts';
import { type ExpandAppOptions, expandApp } from './expand-app.ts';

/**
 * A loaded declaration module as the release commands read it: a short declaration
 * (`export default defineApp(...)`) becomes the managed application it stands for, derived from
 * the repository it sits in; any other module is passed through as it is. A module that exports a
 * short declaration beside a lower-level one is refused: one project, one declaration.
 */
export async function releaseDeclarationOf(
  module: ReleaseProjectDeclaration,
  projectRoot: string,
  options: ExpandAppOptions = {},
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
  return {
    ...module,
    managedApplicationRelease: await expandApp(parsed.data, projectRoot, options),
  };
}
