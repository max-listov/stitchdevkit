import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isPlainRecord } from './consumer-manifest-discovery.ts';
import { lstatOrNull, readDirentsOrNull, statOrNull } from './fs-presence.ts';

const BUILT_OUTPUT_DIRS = new Set(['dist', 'build', 'lib', 'out']);
const SKIPPED_WALK_DIRS = new Set(['node_modules', '.git']);
const SKIPPED_SOURCE_TEST_DIRS = new Set(['__tests__', '__mocks__']);
const SIMPLE_BUILD_CALL = /^(bun|npm|pnpm|yarn)\s+(run\s+)?build$/u;
const SOURCE_TEST_FILE = /\.(test|spec)\.[^./]+$/u;

export type PreviewPackBuildPlan =
  'prepack' | 'prepare-build' | 'run-build' | 'prepare-only' | 'none';

export interface DeclaredBuiltOutputs {
  /** Top-level built output directories referenced by the manifest (e.g. `dist`). */
  readonly dirs: readonly string[];
  /** Specific non-glob built output files declared in `main`/`module`/`types`/`bin`/`exports`. */
  readonly files: readonly string[];
}

export interface PreviewPackageBuildSpec {
  readonly plan: PreviewPackBuildPlan;
  readonly scripts: Readonly<Record<string, string>>;
  readonly hasPostpack: boolean;
  readonly builtOutputs: DeclaredBuiltOutputs;
}

interface NewestFileEntry {
  readonly rel: string;
  readonly mtimeMs: number;
}

function readManifestScripts(rawManifest: unknown): Record<string, string> {
  if (!isPlainRecord(rawManifest) || !isPlainRecord(rawManifest.scripts)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawManifest.scripts)) {
    if (typeof value === 'string' && value.trim().length > 0) {
      result[key] = value.trim();
    }
  }
  return result;
}

function normalizeRelativeManifestPath(raw: string): string | null {
  const posix = raw.trim().replaceAll('\\', '/');
  if (posix.length === 0 || posix.startsWith('!') || posix.startsWith('/')) return null;
  const withoutDot = posix.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
  if (
    withoutDot.length === 0 ||
    withoutDot === '.' ||
    withoutDot === '..' ||
    withoutDot.startsWith('../') ||
    withoutDot.includes('/../')
  ) {
    return null;
  }
  return withoutDot;
}

function collectExportPaths(node: unknown, out: string[]): void {
  if (typeof node === 'string') {
    out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectExportPaths(item, out);
    return;
  }
  if (!isPlainRecord(node)) return;
  for (const [key, value] of Object.entries(node)) {
    /* Conditional "source" branches intentionally point at raw source files rather than built outputs. */
    if (key === 'source') continue;
    collectExportPaths(value, out);
  }
}

/** Extract top-level built output directories and concrete built entry files declared by a package manifest. */
export function extractDeclaredBuiltOutputs(rawManifest: unknown): DeclaredBuiltOutputs {
  if (!isPlainRecord(rawManifest)) return { dirs: [], files: [] };
  const rawEntryPaths: string[] = [];
  for (const field of ['main', 'module', 'types', 'typings']) {
    const value = rawManifest[field];
    if (typeof value === 'string') rawEntryPaths.push(value);
  }
  const bin = rawManifest.bin;
  if (typeof bin === 'string') {
    rawEntryPaths.push(bin);
  } else if (isPlainRecord(bin)) {
    for (const value of Object.values(bin)) {
      if (typeof value === 'string') rawEntryPaths.push(value);
    }
  }
  if (rawManifest.exports !== undefined) {
    collectExportPaths(rawManifest.exports, rawEntryPaths);
  }

  const dirs = new Set<string>();
  const files = new Set<string>();
  for (const rawPath of rawEntryPaths) {
    const normalized = normalizeRelativeManifestPath(rawPath);
    if (normalized === null || normalized === 'package.json') continue;
    const top = normalized.split('/')[0] ?? '';
    if (!BUILT_OUTPUT_DIRS.has(top)) continue;
    dirs.add(top);
    if (!normalized.includes('*') && normalized.includes('/')) {
      files.add(normalized);
    }
  }

  if (Array.isArray(rawManifest.files)) {
    for (const entry of rawManifest.files) {
      if (typeof entry !== 'string') continue;
      const normalized = normalizeRelativeManifestPath(entry);
      if (normalized === null) continue;
      const top = normalized.split('/')[0] ?? '';
      if (BUILT_OUTPUT_DIRS.has(top)) dirs.add(top);
    }
  }

  return {
    dirs: [...dirs].sort(),
    files: [...files].sort(),
  };
}

/** Decide how a package tree should be built and verified before or after `bun pm pack`. */
export function inspectPreviewPackageBuildSpec(
  rawManifest: unknown,
): PreviewPackageBuildSpec {
  const scripts = readManifestScripts(rawManifest);
  const hasPrepack = scripts.prepack !== undefined;
  const hasPrepare = scripts.prepare !== undefined;
  const hasBuild = scripts.build !== undefined;
  const hasPostpack = scripts.postpack !== undefined;
  let plan: PreviewPackBuildPlan;
  if (hasPrepack) {
    plan = 'prepack';
  } else if (hasBuild) {
    plan =
      hasPrepare && SIMPLE_BUILD_CALL.test(scripts.prepare ?? '')
        ? 'prepare-build'
        : 'run-build';
  } else if (hasPrepare) {
    plan = 'prepare-only';
  } else {
    plan = 'none';
  }
  return {
    plan,
    scripts,
    hasPostpack,
    builtOutputs: extractDeclaredBuiltOutputs(rawManifest),
  };
}

function rebuildHint(
  packageRoot: string,
  scripts: Readonly<Record<string, string>>,
): string {
  if (scripts.build !== undefined) {
    return `run "bun run build" in ${packageRoot} before packing`;
  }
  const alternate = Object.keys(scripts)
    .sort()
    .find((name) => name.startsWith('build:') || name === 'compile' || name === 'emit');
  if (alternate !== undefined) {
    return `run "bun run ${alternate}" in ${packageRoot} before running devkit preview add, or add a "build" or "prepack" script to package.json`;
  }
  return `rebuild the package in ${packageRoot} before running devkit preview add, or add a "build" or "prepack" script to package.json`;
}

async function newestRegularFile(
  rootDir: string,
  relPrefix: string,
  options: { readonly skipTests: boolean },
): Promise<NewestFileEntry | null> {
  const entries = await readDirentsOrNull(rootDir);
  if (entries === null) return null;
  let newest: NewestFileEntry | null = null;
  for (const entry of entries) {
    const name = entry.name;
    if (name === '.DS_Store') continue;
    const childAbs = path.join(rootDir, name);
    const childRel = `${relPrefix}/${name}`;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIPPED_WALK_DIRS.has(name)) continue;
      if (options.skipTests && SKIPPED_SOURCE_TEST_DIRS.has(name)) continue;
      const nested = await newestRegularFile(childAbs, childRel, options);
      if (nested !== null && (newest === null || nested.mtimeMs > newest.mtimeMs)) {
        newest = nested;
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (options.skipTests && SOURCE_TEST_FILE.test(name)) continue;
    const info = await lstatOrNull(childAbs);
    if (info === null || !info.isFile()) continue;
    if (newest === null || info.mtimeMs > newest.mtimeMs) {
      newest = { rel: childRel, mtimeMs: info.mtimeMs };
    }
  }
  return newest;
}

async function hasSourceDirectory(packageRoot: string): Promise<boolean> {
  const info = await lstatOrNull(path.join(packageRoot, 'src'));
  return info?.isDirectory() === true;
}

/** Refuse when concrete built files or built output directories declared by the manifest are missing or empty. */
async function assertDeclaredBuiltOutputsPresent(
  packageRoot: string,
  spec: PreviewPackageBuildSpec,
): Promise<void> {
  const { dirs, files } = spec.builtOutputs;
  if (dirs.length === 0 && files.length === 0) return;
  const missing: string[] = [];
  const missingDirs = new Set<string>();
  const hasSrc = await hasSourceDirectory(packageRoot);
  for (const dir of dirs) {
    const dirInfo = await lstatOrNull(path.join(packageRoot, dir));
    if (dirInfo === null || !dirInfo.isDirectory()) {
      missingDirs.add(dir);
      missing.push(`${dir}/`);
      continue;
    }
    if (hasSrc) {
      const newest = await newestRegularFile(path.join(packageRoot, dir), dir, {
        skipTests: false,
      });
      if (newest === null) {
        missingDirs.add(dir);
        missing.push(`${dir}/`);
      }
    }
  }
  for (const rel of files) {
    const top = rel.split('/')[0] ?? '';
    if (missingDirs.has(top)) continue;
    const info = await statOrNull(path.join(packageRoot, rel));
    if (info === null || !info.isFile()) missing.push(rel);
  }
  if (missing.length > 0) {
    throw new Error(
      `package-preview-build-missing: ${packageRoot} declares built output (${missing.join(', ')}) that is missing or empty; ${rebuildHint(packageRoot, spec.scripts)}`,
    );
  }
}

/**
 * Refuse when a package with no build/prepack step declares built output (`dist`/`build`/`lib`/`out`)
 * that is missing or older than `src/`. Packages whose sources are the shipped payload pass untouched.
 */
async function assertBuiltOutputsNotStale(
  packageRoot: string,
  spec: PreviewPackageBuildSpec,
): Promise<void> {
  if (spec.builtOutputs.dirs.length === 0 && spec.builtOutputs.files.length === 0) return;
  await assertDeclaredBuiltOutputsPresent(packageRoot, spec);
  if (!(await hasSourceDirectory(packageRoot))) return;
  const newestSource = await newestRegularFile(path.join(packageRoot, 'src'), 'src', {
    skipTests: true,
  });
  if (newestSource === null) return;
  for (const dir of spec.builtOutputs.dirs) {
    const newestBuilt = await newestRegularFile(path.join(packageRoot, dir), dir, {
      skipTests: false,
    });
    if (newestBuilt === null) {
      throw new Error(
        `package-preview-build-missing: ${packageRoot} declares built output (${dir}/) that is missing or empty; ${rebuildHint(packageRoot, spec.scripts)}`,
      );
    }
    if (newestSource.mtimeMs > newestBuilt.mtimeMs) {
      throw new Error(
        `package-preview-stale-build: ${packageRoot} has built output (${dir}/, newest ${newestBuilt.rel}) older than source (${newestSource.rel}); ${rebuildHint(packageRoot, spec.scripts)}`,
      );
    }
  }
}

/**
 * Read `package.json`, run `bun run build` when the package declares `scripts.build` without a
 * `prepack` (or direct-build `prepare`) hook, pack the tree via `runPack`, and refuse stale or
 * missing built outputs when no build hook ran.
 */
export async function packPackageTreeWithBuildGuard(input: {
  readonly packageRoot: string;
  readonly runBuild: (packageRoot: string) => Promise<void>;
  readonly runPack: (packageRoot: string) => Promise<void>;
}): Promise<void> {
  const rawManifest: unknown = JSON.parse(
    await readFile(path.join(input.packageRoot, 'package.json'), 'utf8'),
  );
  const spec = inspectPreviewPackageBuildSpec(rawManifest);

  if (spec.plan === 'run-build') {
    await input.runBuild(input.packageRoot);
    await assertDeclaredBuiltOutputsPresent(input.packageRoot, spec);
    await input.runPack(input.packageRoot);
    return;
  }

  if (spec.plan === 'none') {
    await assertBuiltOutputsNotStale(input.packageRoot, spec);
    await input.runPack(input.packageRoot);
    return;
  }

  await input.runPack(input.packageRoot);

  if (!spec.hasPostpack) {
    if (spec.plan === 'prepare-only') {
      await assertBuiltOutputsNotStale(input.packageRoot, spec);
    } else {
      await assertDeclaredBuiltOutputsPresent(input.packageRoot, spec);
    }
  }
}
