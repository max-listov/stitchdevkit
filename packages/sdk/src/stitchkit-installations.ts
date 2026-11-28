import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { programStitchkitImports } from './program-stitchkit-imports.ts';

/** One installation of StitchKit the program's import graph reaches, and the first way it gets there. */
interface StitchkitInstallation {
  /** The installation directory, `…/node_modules/stitchkit`. */
  root: string;
  /** The first chain of imports from the program's entrypoint, each as `file:line`. */
  chain: string[];
}

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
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

/**
 * Which installations of StitchKit a program built from `entrypoint` reaches, and how.
 *
 * The walk follows the project's own files; a package is where it stops, because what a package
 * imports is its own installation's business. Bare StitchKit imports, including the SDK edge,
 * use the same program provider as native packaging. Explicit foreign paths retain their own
 * installation and this names the first import that carries each.
 */
export function findStitchkitInstallations(input: {
  entrypoint: string;
  /** Where the suite's own package is installed for this program; its StitchKit is one edge. */
  devkitRoot?: string;
}): StitchkitInstallation[] {
  const found = new Map<string, string[]>();
  const provider = programStitchkitImports(input.entrypoint);
  const seen = new Set<string>();
  const queue: Array<{ file: string; chain: string[] }> = [
    { file: path.resolve(input.entrypoint), chain: [] },
  ];
  if (input.devkitRoot !== undefined) {
    try {
      const resolved = provider
        ? provider.resolve('stitchkit')
        : Bun.resolveSync('stitchkit', input.devkitRoot);
      const root = installationOf(resolved);
      if (root !== null)
        found.set(root, [`${input.devkitRoot} (the suite's own import)`]);
    } catch {
      /* tolerates: a suite whose StitchKit does not resolve from here adds no installation to the walk; the packer says why. */
    }
  }
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || seen.has(next.file) || !SOURCE_FILE.test(next.file)) continue;
    seen.add(next.file);
    if (!existsSync(next.file)) continue;
    const source = readFileSync(next.file, 'utf8');
    const loader = LOADERS[path.extname(next.file)] ?? 'ts';
    let imports: ReturnType<Bun.Transpiler['scanImports']>;
    try {
      imports = new Bun.Transpiler({ loader }).scanImports(source);
    } catch {
      // tolerates: a file that is not valid source adds no import to the walk; the bundler refuses it with its own message.
      continue;
    }
    for (const entry of imports) {
      const here = `${path.relative(path.dirname(input.entrypoint), next.file) || next.file}:${lineOf(source, entry.path)}`;
      const chain = [...next.chain, here];
      let resolved: string;
      try {
        resolved =
          provider && /^stitchkit(?:\/|$)/.test(entry.path)
            ? provider.resolve(entry.path)
            : Bun.resolveSync(entry.path, path.dirname(next.file));
      } catch {
        /* tolerates: an import that does not resolve here is the bundler's to refuse; it cannot be an installation of this walk. */
        continue;
      }
      if (resolved.includes(`${path.sep}node_modules${path.sep}`)) {
        const root = installationOf(resolved);
        if (root !== null && !found.has(root)) found.set(root, chain);
        continue;
      }
      queue.push({ file: resolved, chain });
    }
  }
  return [...found].map(([root, chain]) => ({ root, chain }));
}

/** The sentence that goes beside a packer's refusal, or null when the graph reaches one installation or none. */
export function describeStitchkitInstallations(
  installations: readonly StitchkitInstallation[],
): string | null {
  if (installations.length < 2) return null;
  return [
    `The program imports ${installations.length} installations of StitchKit:`,
    ...installations.map(
      (installation) => `  ${installation.root} ← ${installation.chain.join(' → ')}`,
    ),
    'Use bare StitchKit imports so the program provider owns them; explicit paths to another installation cannot share its native loader.',
  ].join('\n');
}
