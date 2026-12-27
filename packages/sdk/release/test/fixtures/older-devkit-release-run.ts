import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { requireProcess } from '../../../../../test/fixtures/run-process.ts';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { publishOnce } from './publish-once.ts';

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

const OLDER_DEVKIT_INSTALL_TIMEOUT_MS = 300_000;
const OLDER_DEVKIT_HOLD_LIMIT_MS = OLDER_DEVKIT_INSTALL_TIMEOUT_MS + 60_000;

/**
 * Persistent cache root for the immutable older DevKit npm install: root uses the machine's
 * `/var/cache/stitchdevkit`, any other account uses its own `$XDG_CACHE_HOME/stitchdevkit`
 * (or `~/.cache/stitchdevkit`). Mirrors `persistentGoToolchainCache` so isolated gate runs do
 * not re-download `stitchdevkit@${OLDER_DEVKIT_VERSION}` from npm on every run.
 */
function persistentOlderDevkitCacheRoot(
  uid: number = process.getuid?.() ?? 0,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string {
  const base =
    uid === 0
      ? '/var/cache/stitchdevkit'
      : path.join(
          environment.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
          'stitchdevkit',
        );
  return path.join(base, `older-devkit-${uid}`);
}

async function privateCacheRoot(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  const uid = process.getuid?.();
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o022) !== 0
  )
    throw new Error(
      `older-devkit-cache-unsafe: ${directory} is not a private directory owned by uid ${uid}`,
    );
  return directory;
}

async function olderInstallCacheKey(): Promise<string> {
  const hash = createHash('sha256');
  hash.update(
    ['v1', OLDER_DEVKIT_VERSION, Bun.version, process.platform, process.arch].join('\0'),
  );
  for (const file of ['real-systemd-managed-project.ts', 'real-systemd-release-run.ts']) {
    hash.update('\0');
    hash.update(file);
    hash.update('\0');
    hash.update(await readFile(path.join(FIXTURES, file)));
  }
  return `stitchdevkit-${OLDER_DEVKIT_VERSION}-${hash.digest('hex').slice(0, 12)}`;
}

async function verifyInstalledVersion(installRoot: string): Promise<void> {
  const packageRoot = path.join(installRoot, 'node_modules/stitchdevkit');
  const installed = JSON.parse(
    await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
  );
  if (installed.version !== OLDER_DEVKIT_VERSION)
    throw new Error(
      `installed DevKit ${installed.version}, wanted ${OLDER_DEVKIT_VERSION}`,
    );
}

/**
 * Ensures the immutable `stitchdevkit@${OLDER_DEVKIT_VERSION}` install exists in the uid-owned
 * persistent cache, links its `node_modules` into `root`, and writes the retargeted runner
 * wrappers for this checkout/snapshot into `root`.
 */
export async function olderDevkitRunner(root: string): Promise<string> {
  const cacheRoot = await privateCacheRoot(persistentOlderDevkitCacheRoot());
  const cachedInstall = path.join(cacheRoot, await olderInstallCacheKey());
  await publishOnce(
    cachedInstall,
    async (scratch) => {
      await writeFileExactMode(
        path.join(scratch, 'package.json'),
        `${JSON.stringify({ private: true, dependencies: { stitchdevkit: OLDER_DEVKIT_VERSION } })}\n`,
        { mode: 0o644 },
      );
      await requireProcess(
        ['bun', 'install', '--no-progress', '--no-save', '--prefer-offline'],
        scratch,
        { timeoutMs: OLDER_DEVKIT_INSTALL_TIMEOUT_MS },
      );
      await verifyInstalledVersion(scratch);
    },
    OLDER_DEVKIT_HOLD_LIMIT_MS,
  );
  await verifyInstalledVersion(cachedInstall);
  await Promise.all([
    symlink(path.join(cachedInstall, 'node_modules'), path.join(root, 'node_modules')),
    symlink(path.join(cachedInstall, 'package.json'), path.join(root, 'package.json')),
  ]);
  const packageRoot = path.join(root, 'node_modules/stitchdevkit');
  await Promise.all([
    olderBindings(packageRoot, root),
    rewritten('real-systemd-managed-project.ts', packageRoot, root),
  ]);
  return await rewritten('real-systemd-release-run.ts', packageRoot, root);
}
