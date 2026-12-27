import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DEV_SDK_VERSION_PATTERN } from '../packages/sdk/src/dev-sdk/contract.ts';
import { restampArchiveVersion } from '../packages/sdk/src/dev-sdk/restamp.ts';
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
 * package from npm while the checkout itself runs the tree's. A dev build (`-dev.s<12 hex>`) is the
 * exception: it stands in for the release it will become, and `withTreePackages` serves it under
 * the pinned version, so a consumer's ranges read it as they will read that release.
 *
 * The ordinary stages run as the gate account, which reads what everybody may read. An archive
 * closed to it would fail inside a test minutes later, so it is refused here.
 */
export async function treePackages(
  root: string,
): Promise<readonly (PackedArchive & { archiveVersion: string })[]> {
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
      if (((await stat(archivePath)).mode & 0o004) === 0)
        throw new Error(
          `gate-tree-package-closed: ${archivePath} is closed to the account of the gates; run chmod 644 on it`,
        );
      const { version } = await archiveManifest(archivePath);
      const pinned = dependencies[name];
      if (
        pinned === undefined ||
        (pinned !== version && !DEV_SDK_VERSION_PATTERN.test(version))
      )
        throw new Error(
          `gate-tree-package-version: ${archivePath} is ${name} ${version} and packages/sdk pins ${pinned ?? 'nothing'}`,
        );
      return { name, version: pinned, archivePath, archiveVersion: version };
    }),
  );
}

/**
 * What the registry of the run serves for an archive: the archive under the version the package
 * pins, and a dev build under its own number too, because a test that reads the version of the
 * installed package asks the registry for that one.
 */
async function servedVersions(
  { archiveVersion, ...archive }: PackedArchive & { archiveVersion: string },
  directory: string,
): Promise<readonly PackedArchive[]> {
  if (archiveVersion === archive.version) return [archive];
  const stageDir = path.join(directory, archive.name.replaceAll('/', '-'));
  await mkdir(stageDir, { recursive: true });
  const archivePath = await restampArchiveVersion({
    archive: archive.archivePath,
    version: archive.version,
    stageDir,
  });
  return [
    { ...archive, archivePath },
    { ...archive, version: archiveVersion },
  ];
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
  const directory = path.join(input.scratchRoot, 'tree-packages');
  const registry = await startPackageRegistry({
    overlays: (
      await Promise.all(archives.map((archive) => servedVersions(archive, directory)))
    ).flat(),
  });
  try {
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
