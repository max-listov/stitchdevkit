import path from 'node:path';
import { resolveConsumerInstallRoots } from '../consumer-install-roots.ts';
import { discoverNpmDevkitDeclarations } from '../installed-npm-declarations.ts';

/**
 * The install roots of a project: the project root with its workspaces, and every root apart
 * from them that the project's DevKit declarations name — a release engine installed in
 * `scripts/release` with a lockfile of its own is upgraded and verified like the application.
 * The declarations are the project's typed statement of where DevKit is installed, so a stray
 * `package.json` (a vendored example, a fixture) is never taken for a root.
 */
export async function projectInstallRoots(projectRoot: string): Promise<string[]> {
  const root = path.resolve(projectRoot);
  const discovery = await discoverNpmDevkitDeclarations(root);
  const files =
    discovery.status === 'declared'
      ? discovery.declarations.map((declaration) => declaration.file)
      : discovery.status === 'file-only'
        ? discovery.packageFiles.map((relative) => path.join(root, relative))
        : [];
  if (files.length === 0) return [root];
  const { roots } = await resolveConsumerInstallRoots(root, files);
  return [root, ...roots.filter((installRoot) => installRoot !== root).sort()];
}
