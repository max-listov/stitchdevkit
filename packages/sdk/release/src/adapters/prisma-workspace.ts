import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { lstatOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { resolveThroughExistingAncestor } from '../../../src/path-ancestor.ts';

const PRISMA_CONFIG_EXTENSIONS: readonly string[] = [
  '.js',
  '.ts',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
];

const PRISMA_CONFIG_STEMS: readonly string[] = [
  'prisma7.config',
  '.config/prisma7',
  'prisma.config',
  'prisma.config/index',
  '.config/prisma',
  '.config/prisma/index',
  '.config/prisma.config',
  '.config/prisma.config/index',
];

/** Default Prisma 7 config candidates in `@prisma/config` + `c12` discovery order. */
export const PRISMA_DEFAULT_CONFIG_CANDIDATES: readonly string[] =
  PRISMA_CONFIG_STEMS.flatMap((stem) =>
    PRISMA_CONFIG_EXTENSIONS.map((ext) => `${stem}${ext}`),
  );

function joinRelative(base: string, leaf: string): string {
  return base === '.' ? leaf : `${base}/${leaf}`;
}

function isContainedInsideRoot(realRoot: string, realTarget: string): boolean {
  const relative = path.relative(realRoot, realTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Verify that `relativePath` (including any intermediate ancestor symlinks when the leaf is
 * absent) resolves inside `realRoot`, failing closed on broken or escaping symlinks.
 */
async function assertPathContained(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly relativePath: string;
  readonly label: string;
}): Promise<void> {
  const candidate = path.join(input.releaseRoot, input.relativePath);
  const resolved = await resolveThroughExistingAncestor(candidate, {
    onBrokenSymlink: (_symlinkPath, cause) =>
      new Error(
        `Prisma migration adapter ${input.label} is a broken symlink: ${input.relativePath}`,
        { cause },
      ),
  });
  if (!isContainedInsideRoot(input.realRoot, resolved)) {
    throw new Error(
      `Prisma migration adapter ${input.label} escapes release root: ${input.relativePath}`,
    );
  }
}

function collectSubdirectoryAncestors(relativePath: string): string[] {
  const directories: string[] = [];
  let current = path.posix.dirname(relativePath);
  while (current !== '.' && current !== '') {
    directories.push(current);
    const parent = path.posix.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return directories;
}

/**
 * Check whether every directory prefix of `relativePath` under `baseDirectory` is a real
 * directory contained in `realRoot`, returning `false` on absent or non-directory segments
 * (preventing `ENOTDIR` on regular files) while failing closed on broken/escaping symlinks.
 */
async function ensureContainedParentDirectories(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly baseDirectory: string;
  readonly relativeLeaf: string;
  readonly label: string;
  readonly directoryCache: Map<string, boolean>;
}): Promise<boolean> {
  const segments = input.relativeLeaf.split('/');
  let prefix = '';
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    prefix = prefix === '' ? segment : `${prefix}/${segment}`;
    const relativeDir = joinRelative(input.baseDirectory, prefix);
    const cached = input.directoryCache.get(relativeDir);
    if (cached !== undefined) {
      if (!cached) return false;
      continue;
    }
    const absoluteDir = path.join(input.releaseRoot, relativeDir);
    const entry = await lstatOrNull(absoluteDir);
    if (entry === null) {
      input.directoryCache.set(relativeDir, false);
      return false;
    }
    if (entry.isSymbolicLink()) {
      await assertPathContained({
        realRoot: input.realRoot,
        releaseRoot: input.releaseRoot,
        relativePath: relativeDir,
        label: input.label,
      });
      const targetInfo = await statOrNull(absoluteDir);
      const isDir = targetInfo?.isDirectory() === true;
      input.directoryCache.set(relativeDir, isDir);
      if (!isDir) return false;
      continue;
    }
    const isDir = entry.isDirectory();
    input.directoryCache.set(relativeDir, isDir);
    if (!isDir) return false;
  }
  return true;
}

async function probeContainedRegularFile(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly baseDirectory: string;
  readonly relativeLeaf: string;
  readonly label: string;
  readonly directoryCache: Map<string, boolean>;
}): Promise<string | null> {
  const baseCheck =
    input.baseDirectory === '.'
      ? true
      : (
          await statOrNull(path.join(input.releaseRoot, input.baseDirectory))
        )?.isDirectory() === true;
  if (!baseCheck) return null;

  const parentsOk = await ensureContainedParentDirectories(input);
  if (!parentsOk) return null;

  const relativePath = joinRelative(input.baseDirectory, input.relativeLeaf);
  const absolutePath = path.join(input.releaseRoot, relativePath);
  const entry = await lstatOrNull(absolutePath);
  if (entry === null) return null;
  if (entry.isSymbolicLink()) {
    await assertPathContained({
      realRoot: input.realRoot,
      releaseRoot: input.releaseRoot,
      relativePath,
      label: input.label,
    });
    const targetInfo = await statOrNull(absolutePath);
    return targetInfo?.isFile() === true ? relativePath : null;
  }
  return entry.isFile() ? relativePath : null;
}

async function findPrismaConfigInDirectory(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly relativeDirectory: string;
}): Promise<string | null> {
  const directoryCache = new Map<string, boolean>();
  for (const candidate of PRISMA_DEFAULT_CONFIG_CANDIDATES) {
    const matched = await probeContainedRegularFile({
      realRoot: input.realRoot,
      releaseRoot: input.releaseRoot,
      baseDirectory: input.relativeDirectory,
      relativeLeaf: candidate,
      label: 'config',
      directoryCache,
    });
    if (matched !== null) return matched;
  }
  return null;
}

async function probeLocalPrismaBin(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly relativeDirectory: string;
}): Promise<boolean> {
  const matched = await probeContainedRegularFile({
    realRoot: input.realRoot,
    releaseRoot: input.releaseRoot,
    baseDirectory: input.relativeDirectory,
    relativeLeaf: 'node_modules/.bin/prisma',
    label: 'prisma binary',
    directoryCache: new Map<string, boolean>(),
  });
  return matched !== null;
}

async function discoverWorkspaceCwd(input: {
  readonly realRoot: string;
  readonly releaseRoot: string;
  readonly schema: string;
  readonly config: string | undefined;
}): Promise<string | undefined> {
  const configAncestors =
    input.config === undefined ? [] : collectSubdirectoryAncestors(input.config);
  const configAncestorSet = new Set(configAncestors);
  const schemaAncestors = collectSubdirectoryAncestors(input.schema);
  const candidates = [...new Set([...configAncestors, ...schemaAncestors])];

  for (const directory of candidates) {
    await assertPathContained({
      realRoot: input.realRoot,
      releaseRoot: input.releaseRoot,
      relativePath: directory,
      label: 'discovered workspace cwd',
    });
    if (
      await probeLocalPrismaBin({
        realRoot: input.realRoot,
        releaseRoot: input.releaseRoot,
        relativeDirectory: directory,
      })
    ) {
      return directory;
    }

    if (input.config === undefined) {
      const matchedConfig = await findPrismaConfigInDirectory({
        realRoot: input.realRoot,
        releaseRoot: input.releaseRoot,
        relativeDirectory: directory,
      });
      if (matchedConfig !== null) return directory;
    } else if (configAncestorSet.has(directory)) {
      const manifest = await probeContainedRegularFile({
        realRoot: input.realRoot,
        releaseRoot: input.releaseRoot,
        baseDirectory: directory,
        relativeLeaf: 'package.json',
        label: 'workspace manifest',
        directoryCache: new Map<string, boolean>(),
      });
      if (manifest !== null) return directory;
    }
  }
  return undefined;
}

/**
 * Resolve the effective repository-relative working directory for `prisma migrate status` and
 * enforce fail-closed `realpath` containment across the full execution perimeter.
 *
 * Explicit `cwd` always wins (`'.'` pins execution to `releaseRoot` and disables auto-discovery).
 * When `cwd` is omitted, walks ancestor directories strictly below `releaseRoot` to locate a
 * Bun workspace database package holding `node_modules/.bin/prisma`, a Prisma 7 config file, or
 * (when `config` is explicit) a `package.json` owning that config file. Regardless of how the
 * working directory is selected, verifies containment inside `releaseRoot` for `cwd`, `schema`,
 * the explicit or auto-loaded Prisma config, and reachable `node_modules/.bin/prisma` binaries.
 */
export async function resolvePrismaExecutionCwd(input: {
  readonly releaseRoot: string;
  readonly schema: string;
  readonly cwd: string | undefined;
  readonly config: string | undefined;
}): Promise<string | undefined> {
  const realRoot = await realpath(input.releaseRoot);

  const effectiveCwd =
    input.cwd !== undefined
      ? input.cwd === '.'
        ? undefined
        : input.cwd
      : await discoverWorkspaceCwd({
          realRoot,
          releaseRoot: input.releaseRoot,
          schema: input.schema,
          config: input.config,
        });

  if (effectiveCwd !== undefined) {
    await assertPathContained({
      realRoot,
      releaseRoot: input.releaseRoot,
      relativePath: effectiveCwd,
      label: 'cwd',
    });
  }

  await assertPathContained({
    realRoot,
    releaseRoot: input.releaseRoot,
    relativePath: input.schema,
    label: 'schema',
  });

  if (input.config !== undefined) {
    await assertPathContained({
      realRoot,
      releaseRoot: input.releaseRoot,
      relativePath: input.config,
      label: 'config',
    });
  } else {
    await findPrismaConfigInDirectory({
      realRoot,
      releaseRoot: input.releaseRoot,
      relativeDirectory: effectiveCwd ?? '.',
    });
  }

  const binSearchDirs =
    effectiveCwd === undefined
      ? ['.']
      : [effectiveCwd, ...collectSubdirectoryAncestors(effectiveCwd), '.'];
  for (const directory of binSearchDirs) {
    await probeLocalPrismaBin({
      realRoot,
      releaseRoot: input.releaseRoot,
      relativeDirectory: directory,
    });
  }

  return effectiveCwd;
}
