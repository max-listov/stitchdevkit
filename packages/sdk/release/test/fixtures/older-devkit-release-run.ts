import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import { writeFileExactMode } from '../../../src/index.ts';

/**
 * The published DevKit a node ran before this one, and the release runner of the tests made to run
 * with it, so a release can be prepared and activated by the older engine and rolled back by this
 * one (and the other way round) on the host's real systemd.
 *
 * The runner is `real-systemd-release-run.ts` itself with its imports of the package's sources
 * pointed at the published package's emitted modules, which mirror them file for file: the
 * deployment the two engines release is declared by the same lines.
 */
export const OLDER_DEVKIT_VERSION = '0.309.1';

const FIXTURES = import.meta.dir;
const RELEASE_SOURCE = path.resolve(FIXTURES, '../../src');
const SDK_SOURCE = path.resolve(FIXTURES, '../../../src');

function retarget(specifier: string, packageRoot: string): string {
  if (!specifier.startsWith('.')) return specifier;
  const target = path.resolve(FIXTURES, specifier);
  const mirrors: { source: string; emitted: string }[] = [
    { source: RELEASE_SOURCE, emitted: path.join(packageRoot, 'release/src') },
    { source: SDK_SOURCE, emitted: path.join(packageRoot, 'src') },
  ];
  for (const { source, emitted } of mirrors) {
    const relative = path.relative(source, target);
    if (!relative.startsWith('..') && !path.isAbsolute(relative))
      return path.join(emitted, relative.replace(/\.ts$/, '.js'));
  }
  return target;
}

async function rewritten(
  file: string,
  packageRoot: string,
  into: string,
): Promise<string> {
  const source = await readFile(path.join(FIXTURES, file), 'utf8');
  const out = path.join(into, file);
  await writeFileExactMode(
    out,
    source.replace(
      /(from |import\()'([^']+)'/g,
      (_whole, lead: string, specifier: string) =>
        LOCAL_MODULES.includes(specifier)
          ? `${lead}'${specifier}'`
          : `${lead}'${retarget(specifier, packageRoot)}'`,
    ),
    { mode: 0o644 },
  );
  return out;
}

/** The fixtures the runner imports that sit beside it in the older root, written there. */
const LOCAL_MODULES = ['./real-systemd-managed-project.ts', './bound-release-project.ts'];

/**
 * The older engine's `bound…` helpers. The fixtures write a deployment with its node's facts in one
 * literal and bind it through `bound-release-project.ts`; an engine from before the declaration and
 * its node were separated took those facts in the declaration itself, so for it the helpers are its
 * own `define…`, and nothing of this checkout's sources is loaded beside the older package.
 */
async function olderBindings(packageRoot: string, into: string): Promise<void> {
  const emitted = (file: string) =>
    JSON.stringify(path.join(packageRoot, 'release/src', file));
  await writeFileExactMode(
    path.join(into, 'bound-release-project.ts'),
    [
      `export { defineReleaseProject as boundReleaseProject } from ${emitted('contract/project.js')};`,
      `export { defineManagedApplicationRelease as boundManagedApplicationRelease } from ${emitted('managed-application/managed-application-release.js')};`,
      '',
    ].join('\n'),
    { mode: 0o644 },
  );
}

/**
 * Installs the older DevKit under `root` (from the registry, or Bun's cache where the node already
 * has it) and returns the runner that releases with it.
 */
export async function olderDevkitRunner(root: string): Promise<string> {
  await writeFileExactMode(
    path.join(root, 'package.json'),
    `${JSON.stringify({ private: true, dependencies: { stitchdevkit: OLDER_DEVKIT_VERSION } })}\n`,
    { mode: 0o644 },
  );
  await requireProcess(['bun', 'install', '--no-progress', '--no-save'], root, {
    timeoutMs: 300_000,
  });
  const packageRoot = path.join(root, 'node_modules/stitchdevkit');
  const installed = JSON.parse(
    await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
  );
  if (installed.version !== OLDER_DEVKIT_VERSION)
    throw new Error(
      `installed DevKit ${installed.version}, wanted ${OLDER_DEVKIT_VERSION}`,
    );
  await olderBindings(packageRoot, root);
  await rewritten('real-systemd-managed-project.ts', packageRoot, root);
  return await rewritten('real-systemd-release-run.ts', packageRoot, root);
}
