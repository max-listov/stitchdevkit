import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  readdirOrEmpty,
  readdirOrNull,
  readTextOrNull,
  statOrNull,
} from '../../src/fs-presence.ts';
import { passedOverFolders } from './repository-files.ts';

/**
 * Dependencies a workspace declares and nothing appears to use.
 *
 * This existed as a copied script in four consumers — three byte-identical and
 * one that had drifted, though the drift turned out to be a formatter and not a
 * decision. Four copies of one check answer one question four times, and the
 * project that edits its copy cannot know the others exist. The rule belongs
 * where the other shared rules are.
 *
 * Ported rather than rewritten: the heuristics below are the ones those
 * consumers have been living with, and changing what counts as "used" while
 * moving the code would have made every difference in the result ambiguous
 * between a move and a fix.
 *
 * What changed is only what a library must not assume: the roots are arguments
 * rather than derived from where the file happens to sit, and the result is
 * returned rather than printed.
 */
const SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  'dist',
  '.next',
  '.turbo',
  'build',
  'coverage',
  '.cache',
]);

const SCANNED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  /*
   * A schema file is where a generator plugin is named and nowhere else, so
   * omitting this extension reports that plugin as an unused dependency. This
   * list was first transcribed from a screen that had cut it short, and the
   * three extensions past the cut went missing — which is why the port
   * disagreed with the script it replaced on exactly one dependency.
   */
  '.prisma',
  '.json',
  '.jsonc',
  '.css',
  '.scss',
  '.html',
  '.md',
  '.mdx',
  '.yml',
  '.yaml',
  '.toml',
  '.env',
  '.sh',
]);

/**
 * Peers a host package pulls without anyone importing them directly.
 *
 * Declared rather than inferred: a framework's implicit peers are knowledge
 * about that framework, and guessing them from the dependency graph would call
 * a working install unused.
 */
const IMPLICIT_PEERS: Readonly<Record<string, readonly string[]>> = {
  next: ['react', 'react-dom'],
  '@tiptap/react': ['@tiptap/pm', '@tiptap/core'],
  '@tiptap/starter-kit': ['@tiptap/pm', '@tiptap/core'],
};

const IMPLICIT_TYPES: ReadonlySet<string> = new Set([
  'node',
  'bun',
  'react',
  'react-dom',
]);

const ScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()).default({}) });

interface UnusedDependency {
  dependency: string;
  kind: 'dependency' | 'devDependency';
  reason: string;
}

interface UnusedDependencyReport {
  packageName: string;
  declared: number;
  unused: UnusedDependency[];
  /**
   * Declared here, referenced by nothing here, imported by the workspace root. It is used, by the
   * wrong package: named so the declaration can move, not reported as unused.
   */
  usedByRoot: string[];
}

interface WorkspacePackage {
  name: string;
  directory: string;
  manifestPath: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
}

interface FileContents {
  path: string;
  contents: string;
}

async function scannedFiles(
  directory: string,
  passedOver: (folder: string) => boolean,
  found: string[] = [],
): Promise<string[]> {
  const entries = await readdirOrNull(directory);
  if (entries === null) return found;
  for (const entry of entries) {
    const full = path.join(directory, entry);
    if (passedOver(full)) continue;
    /* An entry that vanished between the listing and its `stat` is skipped; one that cannot be read raises. */
    const metadata = await statOrNull(full);
    if (!metadata) continue;
    if (metadata.isDirectory()) {
      await scannedFiles(full, passedOver, found);
      continue;
    }
    const dot = entry.lastIndexOf('.');
    const extension = dot >= 0 ? entry.slice(dot) : '';
    if (
      SCANNED_EXTENSIONS.has(extension) ||
      entry === 'Dockerfile' ||
      entry.startsWith('.env')
    ) {
      found.push(full);
    }
  }
  return found;
}

function literal(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A specifier or any subpath of it, quoted — `react`, `react/jsx-runtime` — or its installed path. */
function importPatterns(dependency: string): RegExp[] {
  const escaped = literal(dependency);
  return [
    new RegExp(`["'\`]${escaped}(?:/[^"'\`]*)?["'\`]`),
    new RegExp(`\\bfrom\\s+["'\`]${escaped}(?:/[^"'\`]*)?["'\`]`),
    /* Files of a package read by path: `node_modules/<package>/…` names it as an import does. */
    new RegExp(`node_modules/${escaped}(?=$|[/"'\`\\s])`, 'm'),
  ];
}

/** A bare mention, which is how a CLI or a config plugin is referenced. */
function bareNamePattern(dependency: string): RegExp {
  return new RegExp(`\\b${literal(dependency)}\\b`);
}

async function readAll(files: readonly string[]): Promise<FileContents[]> {
  const loaded: FileContents[] = [];
  for (const file of files) {
    const contents = await readTextOrNull(file);
    if (contents === null) continue;
    loaded.push({ path: file, contents });
  }
  return loaded;
}

async function readPackage(directory: string): Promise<WorkspacePackage | null> {
  const manifestPath = path.join(directory, 'package.json');
  const raw = await readTextOrNull(manifestPath);
  if (raw === null) return null;
  const manifest = JSON.parse(raw);
  return {
    name: typeof manifest.name === 'string' ? manifest.name : directory,
    directory,
    manifestPath,
    dependencies: manifest.dependencies ?? {},
    devDependencies: manifest.devDependencies ?? {},
    scripts: manifest.scripts ?? {},
  };
}

function importedFrom(
  dependency: string,
  files: readonly FileContents[],
  exclude: string,
): boolean {
  const patterns = importPatterns(dependency);
  return files.some(
    (file) =>
      file.path !== exclude && patterns.some((pattern) => pattern.test(file.contents)),
  );
}

function mentionedIn(
  dependency: string,
  scripts: Readonly<Record<string, string>>,
  extraScripts: Readonly<Record<string, string>>,
  configs: readonly FileContents[],
): boolean {
  const bare = bareNamePattern(dependency);
  return (
    Object.values(scripts).some((value) => bare.test(value)) ||
    Object.values(extraScripts).some((value) => bare.test(value)) ||
    configs.some((file) => bare.test(file.contents))
  );
}

/**
 * The commands a dependency installs, read from its own manifest where the package resolves:
 * the package's `node_modules` first, then each directory up to the workspace root. A string
 * `bin` is named after the package without its scope.
 */
async function installedBins(
  dependency: string,
  packageDirectory: string,
  workspaceRoot: string,
): Promise<string[]> {
  for (
    let directory = packageDirectory;
    directory.startsWith(workspaceRoot);
    directory = path.dirname(directory)
  ) {
    const raw = await readTextOrNull(
      path.join(directory, 'node_modules', dependency, 'package.json'),
    );
    if (raw !== null) {
      const manifest: unknown = (() => {
        try {
          return JSON.parse(raw);
        } catch {
          // tolerates: an installed manifest that does not parse; it declares no command, and judging it is not this report's job.
          return null;
        }
      })();
      const bin: unknown =
        typeof manifest === 'object' && manifest !== null
          ? Reflect.get(manifest, 'bin')
          : undefined;
      if (typeof bin === 'string') return [dependency.replace(/^@[^/]+\//, '')];
      if (bin !== null && typeof bin === 'object') return Object.keys(bin);
      return [];
    }
    if (directory === workspaceRoot) break;
  }
  return [];
}

/** A command at a command position of a script: after a separator, `bunx`, `bun x` or `npx`. */
function runsCommand(
  command: string,
  scripts: Readonly<Record<string, string>>,
): boolean {
  const pattern = new RegExp(`(?:^|[\\s;&|()])${literal(command)}(?=$|[\\s;&|()])`);
  return Object.values(scripts).some((script) => pattern.test(script));
}

function isRootLevelConfig(relative: string): boolean {
  if (relative.includes('/')) return false;
  return /^(.*\.config\.[cm]?[jt]s|biome\.jsonc?|tsconfig.*\.json|postcss\.config\..*|tailwind\.config\..*|next\.config\..*|ecosystem\.config\..*)$/.test(
    relative,
  );
}

/**
 * A `@types/x` package is used when its runtime package is present anywhere in
 * the workspace, not only in the package that declares the types.
 */
function typesPackageIsBacked(
  dependency: string,
  declared: Readonly<Record<string, string>>,
  siblings: readonly WorkspacePackage[],
  self: WorkspacePackage,
): boolean {
  const subject = dependency.slice('@types/'.length);
  if (IMPLICIT_TYPES.has(subject)) return true;
  const runtimeName = subject.includes('__') ? `@${subject.replace('__', '/')}` : subject;
  if (runtimeName in declared) return true;
  return siblings.some(
    (sibling) =>
      sibling !== self &&
      runtimeName in { ...sibling.dependencies, ...sibling.devDependencies },
  );
}

/**
 * Report unused dependencies for every package under `packagesRoot`.
 *
 * `workspaceRoot` supplies the root manifest's scripts and its top-level config
 * files, because a plugin is routinely referenced only from there.
 */
export async function findUnusedDependencies(input: {
  workspaceRoot: string;
  packagesRoot?: string;
}): Promise<UnusedDependencyReport[]> {
  const workspaceRoot = path.resolve(input.workspaceRoot);
  const packagesRoot = input.packagesRoot ?? path.join(workspaceRoot, 'packages');

  const rootManifest = await readFile(path.join(workspaceRoot, 'package.json'), 'utf8');
  const rootScripts = ScriptsSchema.parse(JSON.parse(rootManifest)).scripts;

  const rootConfigFiles = (await readdirOrEmpty(workspaceRoot))
    .filter((entry) => /\.(config\.[cm]?[jt]s|json|jsonc|cjs|mjs|js|ts)$/.test(entry))
    .map((entry) => path.join(workspaceRoot, entry));
  const rootConfigs = await readAll(rootConfigFiles);

  /*
   * What the root itself imports: files whose nearest manifest is the root's, outside the packages
   * and outside any other workspace (an app beside the packages owns its own imports). A dependency
   * only these use is misplaced.
   */
  const ownerOf = new Map<string, string>();
  const nearestManifestDirectory = async (directory: string): Promise<string> => {
    const known = ownerOf.get(directory);
    if (known !== undefined) return known;
    const owner =
      directory === workspaceRoot ||
      !directory.startsWith(`${workspaceRoot}${path.sep}`) ||
      (await statOrNull(path.join(directory, 'package.json')))?.isFile()
        ? directory
        : await nearestManifestDirectory(path.dirname(directory));
    ownerOf.set(directory, owner);
    return owner;
  };
  const rootFiles = [];
  const passedOver = await passedOverFolders(workspaceRoot, SKIP_DIRECTORIES);
  for (const file of await readAll(await scannedFiles(workspaceRoot, passedOver)))
    if (
      !file.path.startsWith(`${packagesRoot}${path.sep}`) &&
      (await nearestManifestDirectory(path.dirname(file.path))) === workspaceRoot
    )
      rootFiles.push(file);

  const directories = await readdirOrEmpty(packagesRoot);
  const packages: WorkspacePackage[] = [];
  for (const entry of directories) {
    const full = path.join(packagesRoot, entry);
    const metadata = await statOrNull(full);
    if (!metadata?.isDirectory()) continue;
    const loaded = await readPackage(full);
    if (loaded) packages.push(loaded);
  }

  const reports: UnusedDependencyReport[] = [];
  for (const workspacePackage of packages) {
    const files = await readAll(
      await scannedFiles(workspacePackage.directory, passedOver),
    );
    const configs = files.filter((file) =>
      isRootLevelConfig(path.relative(workspacePackage.directory, file.path)),
    );
    const declared = {
      ...workspacePackage.dependencies,
      ...workspacePackage.devDependencies,
    };

    const implicitPeers = new Set<string>();
    for (const host of Object.keys(declared)) {
      for (const peer of IMPLICIT_PEERS[host] ?? []) implicitPeers.add(peer);
    }

    const unused: UnusedDependency[] = [];
    const usedByRoot: string[] = [];
    for (const dependency of Object.keys(declared)) {
      /* A workspace link is used by being declared: the link is the usage. */
      if (declared[dependency]?.startsWith('workspace:')) continue;
      if (implicitPeers.has(dependency)) continue;
      if (importedFrom(dependency, files, workspacePackage.manifestPath)) continue;
      if (mentionedIn(dependency, workspacePackage.scripts, rootScripts, configs))
        continue;
      if (mentionedIn(dependency, {}, {}, rootConfigs)) continue;
      const bins = await installedBins(
        dependency,
        workspacePackage.directory,
        workspaceRoot,
      );
      if (
        bins.some(
          (bin) =>
            runsCommand(bin, workspacePackage.scripts) || runsCommand(bin, rootScripts),
        )
      )
        continue;
      if (importedFrom(dependency, rootFiles, path.join(workspaceRoot, 'package.json'))) {
        usedByRoot.push(dependency);
        continue;
      }

      const kind: UnusedDependency['kind'] =
        dependency in workspacePackage.dependencies ? 'dependency' : 'devDependency';

      if (dependency.startsWith('@types/')) {
        if (typesPackageIsBacked(dependency, declared, packages, workspacePackage))
          continue;
        unused.push({
          dependency,
          kind,
          reason: 'no matching runtime package and no usages',
        });
        continue;
      }
      unused.push({
        dependency,
        kind,
        reason:
          'no imports, no command it installs in a script, and no config references',
      });
    }

    reports.push({
      packageName: workspacePackage.name,
      declared: Object.keys(declared).length,
      unused,
      usedByRoot,
    });
  }
  return reports;
}

/** One line a person can act on, for each package that has something to say. */
export function describeUnusedDependencies(
  reports: readonly UnusedDependencyReport[],
): string {
  return reports
    .map((report) =>
      [
        report.unused.length === 0
          ? `✓ ${report.packageName} — ${report.declared} declared, none unused`
          : [
              `✗ ${report.packageName} — ${report.declared} declared, ${report.unused.length} unused`,
              ...report.unused.map(
                (entry) => `    ${entry.dependency} (${entry.kind}) — ${entry.reason}`,
              ),
            ].join('\n'),
        ...report.usedByRoot.map(
          (dependency) =>
            `    ${dependency} — imported only by the workspace root: declare it there`,
        ),
      ].join('\n'),
    )
    .join('\n');
}
