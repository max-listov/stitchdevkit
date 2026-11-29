import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isMissing } from './fs-presence.ts';
import {
  type ProgramStitchkit,
  resolveProgramStitchkitFrom,
} from './program-stitchkit-resolve.ts';

/** One installation of StitchKit the program's import graph reaches, and the first way it gets there. */
interface StitchkitInstallation {
  /** The installation directory, `…/node_modules/stitchkit`. */
  root: string;
  /** The first chain of imports from the program's entrypoint, each as `file:line`. */
  chain: string[];
  /** True when the recorded chain reached StitchKit through a bare `stitchkit` specifier. */
  bare?: boolean;
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const BARE_STITCHKIT = /^stitchkit(?:\/|$)/;
const LOADERS: Readonly<Record<string, 'js' | 'jsx' | 'ts' | 'tsx'>> = {
  '.js': 'js',
  '.mjs': 'js',
  '.cjs': 'js',
  '.jsx': 'jsx',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
  '.tsx': 'tsx',
};

function realPathOrResolved(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch (error) {
    /* tolerates: a missing path has no canonical symlink target yet; keep the resolved path. */
    if (isMissing(error)) return resolved;
    throw error;
  }
}

function installationOf(resolved: string): string | null {
  const real = realpathSync(resolved);
  if (!real.split(path.sep).includes('node_modules')) return null;
  for (let directory = path.dirname(real); ; directory = path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) {
      const metadata: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      return typeof metadata === 'object' &&
        metadata !== null &&
        Reflect.get(metadata, 'name') === 'stitchkit'
        ? directory
        : null;
    }
    if (path.dirname(directory) === directory) return null;
  }
}

function lineOf(source: string, specifier: string): number {
  const index = source.indexOf(specifier);
  return index === -1 ? 1 : source.slice(0, index).split('\n').length;
}

interface ScannedInstallation {
  chain: string[];
  bare: boolean;
}

function scanProgramGraph(
  entrypoint: string,
  provider: ProgramStitchkit | null,
): Map<string, ScannedInstallation> {
  const found = new Map<string, ScannedInstallation>();
  const seen = new Set<string>();
  const entryReal = realPathOrResolved(entrypoint);
  const entryDir = path.dirname(entryReal);
  const queue: Array<{ file: string; chain: string[] }> = [
    { file: entryReal, chain: [] },
  ];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || seen.has(next.file) || !SOURCE_FILE.test(next.file)) continue;
    seen.add(next.file);
    if (!existsSync(next.file)) continue;
    const source = readFileSync(next.file, 'utf8');
    const loader = LOADERS[path.extname(next.file)] ?? 'ts';
    let imports: ReturnType<Bun.Transpiler['scanImports']>;
    try {
      /* Bun.Transpiler.scanImports rejects a leading `#!` shebang; strip it while keeping line numbers. */
      imports = new Bun.Transpiler({ loader }).scanImports(
        source.replace(/^#![^\n]*/, ''),
      );
    } catch {
      // tolerates: a file that is not valid source adds no import to the walk; the bundler refuses it with its own message.
      continue;
    }
    for (const entry of imports) {
      const here = `${path.relative(entryDir, next.file) || next.file}:${lineOf(source, entry.path)}`;
      const chain = [...next.chain, here];
      const isBare = BARE_STITCHKIT.test(entry.path);
      let resolved: string;
      try {
        resolved =
          provider && isBare
            ? provider.resolve(entry.path)
            : Bun.resolveSync(entry.path, path.dirname(next.file));
      } catch {
        /* tolerates: an import that does not resolve here is the bundler's to refuse; it cannot be an installation of this walk. */
        continue;
      }
      let real: string;
      try {
        real = realpathSync(resolved);
      } catch {
        /* tolerates: a disappearing target cannot supply a StitchKit installation to this walk. */
        continue;
      }
      /*
       * Workspace packages resolve through symlinks under `node_modules/@scope/pkg` whose real
       * target is source inside the monorepo. Judge containment on the real path so workspace
       * modules keep walking while external packages stop at their own installation boundary.
       */
      if (real.split(path.sep).includes('node_modules')) {
        const root = installationOf(real);
        if (root !== null) {
          const existing = found.get(root);
          if (!existing) found.set(root, { chain, bare: isBare });
          else if (isBare && !existing.bare) existing.bare = true;
        }
        continue;
      }
      queue.push({ file: real, chain });
    }
  }
  return found;
}

/**
 * Promote a unique workspace bare StitchKit installation to the program provider.
 * Explicit foreign paths and npm aliases are never promoted: they stay subject to the native guard.
 */
function uniqueBareWorkspaceRoot(
  graph: ReadonlyMap<string, ScannedInstallation>,
): string | null {
  if (graph.size !== 1) return null;
  const first = graph.entries().next().value;
  if (!first) return null;
  const [onlyRoot, info] = first;
  if (!info.bare) return null;
  if (
    path.basename(onlyRoot) !== 'stitchkit' ||
    path.basename(path.dirname(onlyRoot)) !== 'node_modules'
  ) {
    return null;
  }
  return onlyRoot;
}

function verifiedWorkspaceProvider(onlyRoot: string): ProgramStitchkit | null {
  const candidate = resolveProgramStitchkitFrom(path.dirname(path.dirname(onlyRoot)));
  if (candidate === null) return null;
  try {
    return realpathSync(candidate.manifest) === path.join(onlyRoot, 'package.json')
      ? candidate
      : null;
  } catch {
    /* tolerates: resolved candidate manifest cannot be canonicalized; treat workspace provider as absent. */
    return null;
  }
}

/**
 * The installed StitchKit provider of a standalone program, never the package download cache.
 * Checks the entrypoint's own directory first, then falls back to the unique bare workspace
 * StitchKit reached by the program's source/workspace import graph.
 */
export function programStitchkitImports(entrypoint: string): ProgramStitchkit | null {
  const direct = resolveProgramStitchkitFrom(path.dirname(entrypoint));
  if (direct !== null) return direct;
  const onlyRoot = uniqueBareWorkspaceRoot(scanProgramGraph(entrypoint, null));
  return onlyRoot === null ? null : verifiedWorkspaceProvider(onlyRoot);
}

/** Directory from which the program's own StitchKit (even an older copy without packaging) resolves. */
export function programStitchkitBaseDirectory(entrypoint: string): string | null {
  const directDir = path.dirname(entrypoint);
  try {
    const manifest = Bun.resolveSync('stitchkit/package.json', directDir);
    if (manifest.split(path.sep).includes('node_modules')) return directDir;
  } catch {
    /* tolerates: entrypoint directory declares no stitchkit; check unique bare workspace graph. */
  }
  const onlyRoot = uniqueBareWorkspaceRoot(scanProgramGraph(entrypoint, null));
  return onlyRoot === null ? null : path.dirname(path.dirname(onlyRoot));
}

/**
 * Which installations of StitchKit a program built from `entrypoint` reaches, and how.
 *
 * The walk follows the project's own files and workspace packages; an external package under
 * `node_modules` is where it stops, because what an external package imports is its own
 * installation's business. Bare StitchKit imports, including the SDK edge, use the same program
 * provider as native packaging. Explicit foreign paths retain their own installation and this
 * names the first import that carries each.
 */
export function findStitchkitInstallations(input: {
  entrypoint: string;
  /** Where the suite's own package is installed for this program; its StitchKit is one edge. */
  devkitRoot?: string;
}): StitchkitInstallation[] {
  const direct = resolveProgramStitchkitFrom(path.dirname(input.entrypoint));
  const found = scanProgramGraph(input.entrypoint, direct);
  let provider = direct;
  if (provider === null) {
    const onlyRoot = uniqueBareWorkspaceRoot(found);
    if (onlyRoot !== null) provider = verifiedWorkspaceProvider(onlyRoot);
  }
  if (input.devkitRoot !== undefined) {
    try {
      /* Resolve through realpath so isolated `.bun/` symlinks resolve DevKit's own sibling StitchKit. */
      const devkitRealRoot = realPathOrResolved(input.devkitRoot);
      const resolved = provider
        ? provider.resolve('stitchkit')
        : Bun.resolveSync('stitchkit', devkitRealRoot);
      const root = installationOf(resolved);
      if (root !== null && !found.has(root)) {
        found.set(root, {
          chain: [`${input.devkitRoot} (the suite's own import)`],
          bare: true,
        });
      }
    } catch {
      /* tolerates: a suite whose StitchKit does not resolve from here adds no installation to the walk; the packer says why. */
    }
  }
  return [...found].map(([root, info]) => ({
    root,
    chain: info.chain,
    bare: info.bare,
  }));
}

/** The sentence that goes beside a packer's refusal, or null when the graph reaches one installation or none. */
export function describeStitchkitInstallations(
  installations: readonly StitchkitInstallation[],
): string | null {
  if (installations.length < 2) return null;
  const lines = installations.map(
    (installation) => `  ${installation.root} <- ${installation.chain.join(' -> ')}`,
  );
  const allBare = installations.every((installation) => installation.bare === true);
  const guidance = allBare
    ? 'Align workspace StitchKit versions or declare a single StitchKit at the repository root so one installation packages the bundle.'
    : 'Use bare StitchKit imports so every import resolves to one installation; explicit paths to another installation cannot be rewritten.';
  return `The program reaches ${installations.length} installations of StitchKit:\n${lines.join('\n')}\n${guidance}`;
}
