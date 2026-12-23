import { basename, relative } from 'node:path';
import { RELEASE_PROJECT_MODULES } from '../../src/release-project-modules.ts';
import { lineOf, snippetAt } from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';
import type { ModuleExport, WorkspaceModule } from './semantic-module-reading.ts';
import { DECLARATION_FILE, type WorkspaceModules } from './semantic-workspace-modules.ts';

/** The marker that keeps an export nobody imports, with its reason: `// unused-export: <reason>`. */
const UNUSED_EXPORT_MARKER = /^[\s*]*unused-export\s*:\s*\S/;
/** A test or compile-time typecheck is not a module anyone imports: its exports are not judged, its imports count. */
const TEST_FILE =
  /(?:^|\/)(?:__tests__|__mocks__)\/|\.(?:test|spec|bench|typecheck)\.[cm]?[jt]sx?$/;
/** A tool reads these by name: `vite.config.ts`, a story. */
const CONVENTION_FILE = /\.(?:config|stories|story)\.[cm]?[jt]sx?$/;
const TOOL_CONFIG = /\.config\.[cm]?[jt]s$/;
const QUOTED_PATH = /['"](\.\.?\/[^'"\n]+)['"]/g;
/** Route and app files a framework loads by their name, and reads names from. */
const FRAMEWORK_BASENAMES = new Set([
  'page',
  'layout',
  'template',
  'loading',
  'error',
  'global-error',
  'not-found',
  'global-not-found',
  'forbidden',
  'unauthorized',
  'default',
  'route',
  'head',
  'opengraph-image',
  'twitter-image',
  'icon',
  'apple-icon',
  'sitemap',
  'robots',
  'manifest',
  'middleware',
  'proxy',
  'instrumentation',
  'instrumentation-client',
  'root',
]);
const FRAMEWORK_DIRECTORY = /(?:^|\/)(?:pages|routes)\//;
/** Expo Router loads every module under a package's `app/` (or `src/app/`) as a route. */
const EXPO_ROUTES = /^(?:src\/)?app\//;
/** Release declaration modules loaded dynamically by `devkit-release` and `devkit-doctor`. */
const RELEASE_DECLARATION_MODULES = new Set<string>(RELEASE_PROJECT_MODULES);

/** One line the rule names: an export nobody takes, or a marker that excuses none. */
export interface WorkspaceModuleFinding {
  file: string;
  line: number;
  snippet: string;
  detail: string;
}

/**
 * A module a framework or a tool loads by where it is and reads names from: a route, a layout, a
 * tool's configuration, a story. Nothing imports it, and every name it exports is read.
 */
function loadedByName(workspace: WorkspaceModules, file: string): boolean {
  const path = relative(workspace.root, file).replaceAll('\\', '/');
  const stem = basename(path).replace(/\.[cm]?[jt]sx?$/, '');
  if (
    CONVENTION_FILE.test(path) ||
    FRAMEWORK_BASENAMES.has(stem) ||
    FRAMEWORK_DIRECTORY.test(path) ||
    RELEASE_DECLARATION_MODULES.has(path) ||
    workspace.releaseModule === path ||
    workspace.documentBlocksModule === path
  )
    return true;
  const owner = workspace.owner(file);
  if (!owner?.dependencies.has('expo-router')) return false;
  return EXPO_ROUTES.test(relative(owner.directory, file).replaceAll('\\', '/'));
}

function judged(workspace: WorkspaceModules, file: string): boolean {
  const path = relative(workspace.root, file).replaceAll('\\', '/');
  return !(
    TEST_FILE.test(path) ||
    DECLARATION_FILE.test(path) ||
    loadedByName(workspace, file)
  );
}

/** Which exports of which module something takes: `*` for all of them. */
function usedExports(workspace: WorkspaceModules): {
  used: Map<string, Set<string>>;
  unplaced: Set<string>;
} {
  const used = new Map<string, Set<string>>();
  const unplaced = new Set<string>();
  const pending: Array<[string, string]> = [];
  const mark = (file: string, name: string) => {
    const names = used.get(file) ?? new Set<string>();
    if (names.has(name)) return;
    names.add(name);
    used.set(file, names);
    pending.push([file, name]);
  };
  const markAll = (from: string, specifier: string, name: string) => {
    for (const file of workspace.resolveAll(from, specifier)) mark(file, name);
  };
  for (const item of workspace.packages)
    for (const entry of item.entries ?? []) mark(entry, '*');
  for (const file of workspace.allFiles()) {
    /* What a framework reads from a route it reads through the route's re-exports too. */
    if (loadedByName(workspace, file)) mark(file, '*');
    for (const specifier of workspace.templateImports(file))
      markAll(file, specifier, '*');
    const module = workspace.module(file);
    if (!module) continue;
    /* A bundler's alias names the module it puts in place of another by its path. */
    if (TOOL_CONFIG.test(file))
      for (const [, named = ''] of module.source.matchAll(QUOTED_PATH))
        markAll(file, named, '*');
    for (const name of module.unplacedNames) unplaced.add(name);
    for (const use of module.uses) {
      for (const name of use.names === '*' ? ['*'] : use.names)
        markAll(file, use.from, name);
    }
  }
  /* A re-export is not a use: it passes the use it receives on to the module it names. */
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [file, name] = next;
    const module = workspace.module(file);
    if (!module) continue;
    const forward = (entry: ModuleExport | undefined) => {
      if (entry?.kind === 'forward') markAll(file, entry.from, entry.imported);
    };
    const entry = name === '*' ? undefined : module.exports.get(name);
    if (name === '*') for (const each of module.exports.values()) forward(each);
    else forward(entry);
    if (entry === undefined) for (const from of module.stars) markAll(file, from, name);
  }
  return { used, unplaced };
}

/**
 * The exports a used export of this module names in its types, directly or through a declaration
 * of the module: a module that infers the type of the used one writes their names into its
 * declarations (`.d.ts`), so dropping their `export` breaks its declaration emit (TS4058).
 */
function namedByUsedTypes(
  module: WorkspaceModule,
  used: ReadonlySet<string> | undefined,
): Set<string> {
  const exportedAs = new Map<string, string[]>();
  for (const [name, entry] of module.exports)
    if (entry.kind === 'local')
      exportedAs.set(entry.local, [...(exportedAs.get(entry.local) ?? []), name]);
  const needed = new Set<string>();
  const seen = new Set<string>();
  const pending = [...(used ?? [])].flatMap((name) => {
    const entry = module.exports.get(name);
    return entry?.kind === 'local' ? [entry.local] : [];
  });
  for (let local = pending.pop(); local !== undefined; local = pending.pop()) {
    if (seen.has(local)) continue;
    seen.add(local);
    for (const mentioned of module.typeReferences.get(local) ?? []) {
      for (const name of exportedAs.get(mentioned) ?? []) needed.add(name);
      pending.push(mentioned);
    }
  }
  return needed;
}

/**
 * Exports of this repository that no module imports and no package publishes. A module's own use
 * of a name does not keep its `export`; a re-export passes a use on to the module it names; a
 * namespace import, a dynamic import and a `require` use every export. A type a used export
 * names in its own types is used too (`namedByUsedTypes`). A package entry (`exports`,
 * `main`, `bin`, …) is public, and so is a whole package whose entry is not in the tree (built
 * output): what it publishes cannot be read from source. Tests (including `*.typecheck.*`
 * compile-time type checks), declaration files, default exports,
 * tool configuration, stories and a framework's route files are not judged, and every name a
 * route or a configuration exports counts as used, so what it re-exports is used too, and so is a
 * module a configuration names by its path. Where a package depends on React Native, an import of
 * `./store` uses the same name of `store.ios.ts` and the other platform files beside it.
 */
export function findUnusedExports(
  workspace: WorkspaceModules,
  files: readonly string[],
): { unused: WorkspaceModuleFinding[]; idleExemptions: WorkspaceModuleFinding[] } {
  const { used, unplaced } = usedExports(workspace);
  const unused: WorkspaceModuleFinding[] = [];
  const idleExemptions: WorkspaceModuleFinding[] = [];
  for (const file of files) {
    const module = workspace.module(file);
    const owner = workspace.owner(file);
    if (!module || !judged(workspace, file) || (owner && owner.entries === null))
      continue;
    const names = used.get(file);
    const named = namedByUsedTypes(module, names);
    const markers = module.comments.filter((comment) =>
      UNUSED_EXPORT_MARKER.test(comment.value),
    );
    const excused = new Set<number>();
    for (const [name, entry] of names?.has('*') ? [] : module.exports) {
      if (name === 'default' || names?.has(name) || named.has(name) || unplaced.has(name))
        continue;
      const start = entry.node.start ?? 0;
      const end = entry.node.end ?? start;
      const excuse = attachedComments(
        module.source,
        markers,
        start,
        end,
        entry.statementStart,
      );
      for (const comment of excuse) excused.add(comment.start);
      if (excuse.length === 0)
        unused.push({
          file,
          line: lineOf(module.source, start),
          snippet: snippetAt(module.source, entry.statementStart, end),
          detail: `"${name}" is exported, but no module imports it and no package entry publishes it: drop the export (and the declaration, if nothing in the file uses it), or keep it with // unused-export: <reason>.`,
        });
    }
    for (const comment of markers)
      if (!excused.has(comment.start))
        idleExemptions.push({
          file,
          line: lineOf(module.source, comment.start),
          snippet: snippetAt(module.source, comment.start, comment.end),
          detail: 'This // unused-export: reason excuses no export: remove it.',
        });
  }
  return { unused, idleExemptions };
}
