import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  archiveManifest,
  type PackedArchive,
  startPackageRegistry,
  TREE_NPM_REGISTRY_ENVIRONMENT,
} from '../test/fixtures/package-registry.ts';

const RootManifestSchema = z.object({
  overrides: z.record(z.string(), z.unknown()).optional(),
});
const PinsSchema = z.object({ dependencies: z.record(z.string(), z.string()) });

/**
 * The packages this checkout takes from an archive of their tree instead of npm: the `file:`
 * entries of the root `overrides`. The published package keeps its ordinary pin, so the archive
 * has to carry the pinned version; another one would leave every consumer of the run with the
 * package from npm while the checkout itself runs the tree's.
 */
export async function treePackages(root: string): Promise<readonly PackedArchive[]> {
  const { overrides = {} } = RootManifestSchema.parse(
    JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')),
  );
  const local = Object.entries(overrides).flatMap(([name, spec]) =>
    typeof spec === 'string' && spec.startsWith('file:')
      ? [{ name, archivePath: path.resolve(root, spec.slice('file:'.length)) }]
      : [],
  );
  if (local.length === 0) return [];
  const { dependencies } = PinsSchema.parse(
    JSON.parse(await readFile(path.join(root, 'packages/sdk/package.json'), 'utf8')),
  );
  return await Promise.all(
    local.map(async ({ name, archivePath }) => {
      const { version } = await archiveManifest(archivePath);
      if (dependencies[name] !== version)
        throw new Error(
          `gate-tree-package-version: ${archivePath} is ${name} ${version} and packages/sdk pins ${dependencies[name] ?? 'nothing'}`,
        );
      return { name, version, archivePath };
    }),
  );
}

/**
 * Give every installation of a gate run the packages of the checkout's tree: a consumer a test
 * installs asks for `stitchkit@<pin>` as a real one would, and a registry of the run answers with
 * the tree's archive. Everything else is passed on to npm. The stages keep a package cache of their
 * own, so bytes npm does not have under that version stay inside the run.
 *
 * The registry is named in the user configuration (`XDG_CONFIG_HOME` for Bun, a user config for
 * npm) and not in `BUN_CONFIG_REGISTRY`, which would overrule the registry a test gives a project.
 */
export async function withTreePackages<T>(
  input: {
    root: string;
    scratchRoot: string;
    report: (line: string) => void;
  },
  run: (environment: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T> {
  const archives = await treePackages(input.root);
  if (archives.length === 0) return await run({});
  const registry = await startPackageRegistry({ overlays: archives });
  try {
    const directory = path.join(input.scratchRoot, 'tree-packages');
    const configuration = path.join(directory, '.npmrc');
    await mkdir(directory, { recursive: true });
    await writeFile(configuration, `registry=${registry.url}/\n`);
    for (const { name, version, archivePath } of archives)
      input.report(
        `→ ${name} ${version} comes from ${archivePath} in every installation of this run; a release needs it on npm`,
      );
    return await run({
      XDG_CONFIG_HOME: directory,
      NPM_CONFIG_USERCONFIG: configuration,
      [TREE_NPM_REGISTRY_ENVIRONMENT]: registry.url,
    });
  } finally {
    registry.close();
  }
}
