import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import { gitQuery } from './git-query.ts';
import { readJsoncFile } from './jsonc.ts';
import { PASSPORT_FILE } from './passport-schema.ts';
import { readModule, type WorkspaceModule } from './semantic-module-reading.ts';

const MODULE_FILE = /\.[cm]?[jt]sx?$/;
/** A declaration file: what it imports counts, what it declares is not judged. */
export const DECLARATION_FILE = /\.d\.[cm]?ts$/;
/** Component files whose script imports count although the scanner does not parse them. */
const TEMPLATE_FILE = /\.(?:vue|svelte|astro|mdx)$/;
const TEMPLATE_IMPORT =
  /\b(?:import|export)\s[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const RELATIVE_SPECIFIER = /^\.\.?(?:\/|$)/;
/** The packages whose bundler (Metro) reads `store.ios.ts` where the source says `./store`. */
const PLATFORM_PACKAGES = ['react-native', 'expo'];
const PLATFORM_FILES = ['ios', 'android', 'native', 'web'].flatMap((platform) =>
  ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx'].map((ext) => `.${platform}.${ext}`),
);

/** A package of the workspace: its directory, its name, what it depends on and what it publishes. */
export interface RepositoryPackage {
  readonly directory: string;
  readonly name: string | null;
  readonly dependencies: ReadonlySet<string>;
  /** The files its manifest publishes, or null when one of them is not in the tree (built output). */
  readonly entries: readonly string[] | null;
  /** The specifier a consumer imports each entry file by: `name` or `name/subpath`. */
  readonly importPaths: ReadonlyMap<string, string>;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value === 'object' && value !== null)
    return Object.values(value).flatMap(stringsIn);
  return [];
}

/** The import specifier of each path a manifest publishes under `exports`, `main` and `module`. */
function importTargets(
  name: string,
  manifest: Record<string, unknown>,
): Array<[string, string]> {
  const exports = manifest.exports;
  const subpaths = record(exports);
  const keyed = Object.keys(subpaths).some((key) => key.startsWith('.'));
  const pairs: Array<[string, string]> = keyed
    ? Object.entries(subpaths)
        .filter(([key]) => !key.includes('*'))
        .flatMap(([key, value]) =>
          stringsIn(value).map((target): [string, string] => [
            `${name}${key.slice(1)}`,
            target,
          ]),
        )
    : stringsIn(exports).map((target): [string, string] => [name, target]);
  for (const field of ['main', 'module'])
    for (const target of stringsIn(manifest[field])) pairs.push([name, target]);
  return pairs;
}

/** Every path a manifest's `exports`, `main`, `module`, `types` and `bin` name. */
function manifestTargets(manifest: Record<string, unknown>): string[] {
  const targets: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') targets.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === 'object' && value !== null)
      Object.values(value).forEach(collect);
  };
  for (const field of ['exports', 'main', 'module', 'types', 'typings', 'bin', 'browser'])
    collect(manifest[field]);
  return targets;
}

/** The most a file listing may print: a quarter of a million paths of a hundred bytes. */
const LISTING_MAX_BYTES = 32 * 1024 * 1024;

/** The repository's files as Git lists them with the scanned ones; null when the root is not a checkout. */
async function repositoryFiles(
  root: string,
  scanned: readonly string[],
): Promise<string[] | null> {
  const listing = await gitQuery(
    root,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    LISTING_MAX_BYTES,
  );
  if (listing === null) return null;
  const listed = new TextDecoder()
    .decode(listing)
    .split('\0')
    .filter((entry) => entry.length > 0 && !entry.split('/').includes('node_modules'))
    .map((entry) => resolve(root, entry));
  return [...new Set([...listed, ...scanned])].filter(
    (file) => existsSync(file) && statSync(file).isFile(),
  );
}

/**
 * The modules and packages of one repository, read once for the rules that judge a module by
 * the others: who imports an export, what a package publishes.
 */
export class WorkspaceModules {
  readonly packages: RepositoryPackage[] = [];
  /** Repo-relative POSIX path declared in root `package.json#stitchdevkit.releaseModule`, if any. */
  releaseModule: string | null = null;
  /** The module the passport names for the document blocks of this repository, if any. */
  readonly documentBlocksModule: string | null;
  private readonly files: Set<string>;
  private readonly modules = new Map<string, WorkspaceModule | null>();
  private readonly resolved = new Map<string, string | null>();
  private platforms: boolean | undefined;

  private constructor(
    readonly root: string,
    files: readonly string[],
  ) {
    this.files = new Set(files);
    const rules = record(record(readJsoncFile(resolve(root, PASSPORT_FILE))).rules);
    const blocks = record(rules.documentBlocks).schemas;
    this.documentBlocksModule = typeof blocks === 'string' ? blocks : null;
    for (const file of this.files)
      if (basename(file) === 'package.json') this.readPackage(file);
  }

  /**
   * The repository at `root` as Git lists it, with the scanned files; null outside a checkout,
   * where the files that import a module cannot be known.
   */
  static async read(
    root: string,
    scanned: readonly string[],
  ): Promise<WorkspaceModules | null> {
    const files = await repositoryFiles(root, scanned);
    return files === null ? null : new WorkspaceModules(root, files);
  }

  /** Every file of the repository Git lists, scanned or not. */
  allFiles(): string[] {
    return [...this.files];
  }

  module(file: string): WorkspaceModule | null {
    const known = this.modules.get(file);
    if (known !== undefined) return known;
    const read = this.files.has(file) && MODULE_FILE.test(file) ? readModule(file) : null;
    this.modules.set(file, read);
    return read;
  }

  /** The specifiers a component file (`.vue`, `.svelte`, `.astro`, `.mdx`) imports. */
  templateImports(file: string): string[] {
    if (!TEMPLATE_FILE.test(file)) return [];
    return [...readFileSync(file, 'utf8').matchAll(TEMPLATE_IMPORT)].map(
      (match) => match[1] ?? match[2] ?? '',
    );
  }

  /** The file of this repository a specifier names from `from`, or null (a package, a missing file). */
  resolve(from: string, specifier: string): string | null {
    const key = `${dirname(from)}\0${specifier}`;
    const known = this.resolved.get(key);
    if (known !== undefined) return known;
    const found = RELATIVE_SPECIFIER.test(specifier)
      ? this.relativeFile(resolve(dirname(from), specifier))
      : this.packageFile(from, specifier);
    this.resolved.set(key, found);
    return found;
  }

  /**
   * Every file a specifier stands for: the one it resolves to and, in a workspace with a React Native
   * package, the platform files beside it, which the bundler takes instead of it on their platform. A
   * module may have platform files alone.
   */
  resolveAll(from: string, specifier: string): string[] {
    const file = this.resolve(from, specifier);
    this.platforms ??= this.packages.some(({ dependencies }) =>
      PLATFORM_PACKAGES.some((name) => dependencies.has(name)),
    );
    if (!this.platforms) return file === null ? [] : [file];
    const base =
      file ??
      (RELATIVE_SPECIFIER.test(specifier) ? resolve(dirname(from), specifier) : null);
    if (base === null) return [];
    const stem = base.replace(MODULE_FILE, '');
    return [
      ...(file === null ? [] : [file]),
      ...PLATFORM_FILES.map((suffix) => stem + suffix).filter((name) =>
        this.files.has(name),
      ),
    ];
  }

  /** The package whose directory holds `file` most closely. */
  owner(file: string): RepositoryPackage | undefined {
    let best: RepositoryPackage | undefined;
    for (const item of this.packages)
      if (
        file.startsWith(item.directory + sep) &&
        (best === undefined || item.directory.length > best.directory.length)
      )
        best = item;
    return best;
  }

  /** The package of this repository a dependency name resolves to from `file`, if it is one. */
  dependencyPackage(file: string, dependency: string): RepositoryPackage | undefined {
    const entry = this.packageFile(file, dependency);
    return entry === null ? undefined : this.owner(entry);
  }

  /** Every name the files publish, through re-exports and `export *`. */
  publishedNames(entries: readonly string[]): Set<string> {
    const names = new Set<string>();
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const module = this.module(file);
      if (!module) return;
      for (const name of module.exports.keys()) if (name !== 'default') names.add(name);
      for (const from of module.stars) {
        const target = this.resolve(file, from);
        if (target) visit(target);
      }
    };
    for (const entry of entries) visit(entry);
    return names;
  }

  private relativeFile(base: string): string | null {
    const stem = base.replace(/\.[cm]?jsx?$/, '');
    const candidates = [
      base,
      ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs'].map((ext) => stem + ext),
      ...['index.ts', 'index.tsx', 'index.js'].map((index) => resolve(base, index)),
    ];
    return candidates.find((candidate) => this.files.has(candidate)) ?? null;
  }

  private packageFile(from: string, specifier: string): string | null {
    if (specifier.startsWith('node:') || specifier.startsWith('bun:')) return null;
    try {
      const target = realpathSync(Bun.resolveSync(specifier, dirname(from)));
      return !target.split(sep).includes('node_modules') && this.files.has(target)
        ? target
        : null;
    } catch {
      // tolerates: a specifier that does not resolve names no file of this repository.
      return null;
    }
  }

  private readPackage(manifestFile: string): void {
    let manifest: Record<string, unknown>;
    try {
      manifest = record(JSON.parse(readFileSync(manifestFile, 'utf8')));
    } catch {
      // tolerates: a manifest that does not parse publishes nothing the scan could read.
      return;
    }
    const directory = dirname(manifestFile);
    if (directory === this.root) {
      const stitchdevkit = record(manifest.stitchdevkit);
      const configured = stitchdevkit.releaseModule;
      if (typeof configured === 'string' && configured.trim().length > 0) {
        this.releaseModule = configured.trim().replaceAll('\\', '/');
      }
    }
    const entries: string[] = [];
    let readable = true;
    for (const target of manifestTargets(manifest)) {
      const files = this.entryFiles(directory, target);
      if (files === null) readable = false;
      else entries.push(...files);
    }
    const name = typeof manifest.name === 'string' ? manifest.name : null;
    const importPaths = new Map<string, string>();
    for (const [specifier, target] of name === null ? [] : importTargets(name, manifest))
      for (const file of this.entryFiles(directory, target) ?? [])
        if (!importPaths.has(file)) importPaths.set(file, specifier);
    this.packages.push({
      directory,
      name,
      importPaths,
      dependencies: new Set(
        [
          'dependencies',
          'devDependencies',
          'peerDependencies',
          'optionalDependencies',
        ].flatMap((field) => Object.keys(record(manifest[field]))),
      ),
      entries: readable ? entries : null,
    });
  }

  /** The source files a manifest target names, expanding a `*` pattern; null when one is absent. */
  private entryFiles(directory: string, target: string): string[] | null {
    const absolute = resolve(directory, target);
    if (absolute.includes('*')) {
      const glob = new Bun.Glob(relative(this.root, absolute).replaceAll('\\', '/'));
      const matched = [...this.files].filter((file) =>
        glob.match(relative(this.root, file).replaceAll('\\', '/')),
      );
      return matched.length > 0 ? matched : null;
    }
    if (!MODULE_FILE.test(absolute)) return [];
    if (this.files.has(absolute)) return [absolute];
    const source = absolute.replace(/\.[cm]?js$/, '.ts');
    return this.files.has(source) ? [source] : null;
  }
}
