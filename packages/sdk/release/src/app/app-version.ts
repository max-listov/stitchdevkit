import type { AppTree } from './app-tree.ts';
import type { AppPackageManifest } from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';

/** What the release of an application without versions says in place of `productRelease`. */
export const UNVERSIONED_APP_REASON =
  'the root package.json holds no "release" and there is no CHANGELOG.md, so a release is named by its commit';

/**
 * Whether the releases of an application carry a version, its notes and its tag.
 *
 * An application says so with any part of it: `release` in the root `package.json`, a `CHANGELOG.md`,
 * or a field of the declaration that only a version has. One that says nothing of versions is
 * released by its commit; one that says a part is held to the whole.
 */
export async function appIsVersioned(
  app: Pick<AppDeclaration, 'releaseTarget' | 'summaryPolicy'>,
  { tree, root }: { tree: AppTree; root: AppPackageManifest },
): Promise<boolean> {
  return (
    root.release !== undefined ||
    app.releaseTarget !== undefined ||
    app.summaryPolicy !== undefined ||
    /* Asked as a pattern: the text of the file has no place in the runner a node is sent. */
    (await tree.glob('CHANGELOG.md')).length > 0
  );
}
