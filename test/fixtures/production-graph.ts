import path from 'node:path';
import {
  localUses,
  type ModuleFacts,
  moduleFacts,
  resolveSpecifier,
} from './module-facts.ts';
import { parseSource } from './source-syntax.ts';

/*
 * The module graph of the production code, read from syntax trees. A file is used when a path of
 * real edges leads to it from something that runs: an entry the package exposes, a script, a
 * template. A real edge is an `import`/`export … from`/`import()`/`require`, or a string that is
 * exactly the name of a file of the package (a resource the code resolves at run time, such as
 * `release/src/node/release/log-rotate-cli.js`). A mention in a comment, a sentence in a message
 * and an edge from a file nothing reaches are not uses, so two files that only import each other
 * stay unused.
 */

export interface ProductionGraph {
  /** Repository path -> text, for every production file (never a test). */
  files: ReadonlyMap<string, string>;
  /** Files that run: package entries, scripts, templates, files a manifest script names. */
  roots: ReadonlySet<string>;
  /** The package `exports` map, key -> repository path. */
  exportsMap: ReadonlyMap<string, string>;
}

/** Why a file is used: it is a root, or the first file found to name it. */
export type Reach = { kind: 'root' } | { kind: 'import' | 'resource'; from: string };

function resourceTarget(
  from: string,
  value: string,
  files: ReadonlyMap<string, string>,
): string | null {
  const candidates = [value, `packages/sdk/${value}`];
  if (value.startsWith('.'))
    candidates.push(
      path.posix.normalize(path.posix.join(path.posix.dirname(from), value)),
    );
  for (const marker of ['stitchdevkit/', 'packages/sdk/']) {
    const at = value.lastIndexOf(marker);
    if (at !== -1) candidates.push(`packages/sdk/${value.slice(at + marker.length)}`);
  }
  for (const candidate of candidates) {
    const target = path.posix.normalize(candidate).replace(/\.js$/u, '.ts');
    if (files.has(target)) return target;
  }
  return null;
}

/** The files reached from the roots, breadth first, each with the edge that first reached it. */
export function reachedFiles(graph: ProductionGraph): Map<string, Reach> {
  const reached = new Map<string, Reach>();
  const queue: string[] = [];
  for (const root of graph.roots)
    if (graph.files.has(root)) {
      reached.set(root, { kind: 'root' });
      queue.push(root);
    }
  const visit = (from: string, target: string | null, kind: 'import' | 'resource') => {
    if (target === null || reached.has(target) || !graph.files.has(target)) return;
    reached.set(target, { kind, from });
    queue.push(target);
  };
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const facts = moduleFacts(next, graph.files.get(next) ?? '');
    for (const edge of facts.imports)
      visit(next, resolveSpecifier(next, edge.specifier, graph.exportsMap), 'import');
    for (const value of facts.strings)
      visit(next, resourceTarget(next, value, graph.files), 'resource');
  }
  return reached;
}

/**
 * The name of a package-script command in a manifest that is a file of the package (`bun
 * src/package-cli.ts` in `packages/sdk/package.json` names `packages/sdk/src/package-cli.ts`).
 */
export function filesNamedByScripts(
  manifest: string,
  directory: string,
  files: ReadonlyMap<string, string>,
): string[] {
  const parsed: unknown = JSON.parse(manifest);
  const scripts = Object(Reflect.get(Object(parsed), 'scripts'));
  const named: string[] = [];
  for (const command of Object.values(scripts))
    for (const match of String(command).matchAll(/[\w./-]+\.ts/gu)) {
      const resolved = path.posix.normalize(path.posix.join(directory, match[0]));
      if (files.has(resolved)) named.push(resolved);
    }
  return named;
}

export interface UnusedExport {
  file: string;
  name: string;
}

function importedNames(
  facts: ReadonlyMap<string, ModuleFacts>,
  exportsMap: ReadonlyMap<string, string>,
): Map<string, Set<string> | 'all'> {
  const imported = new Map<string, Set<string> | 'all'>();
  for (const [file, fact] of facts)
    for (const edge of fact.imports) {
      const target = resolveSpecifier(file, edge.specifier, exportsMap);
      if (target === null || target === file) continue;
      const known = imported.get(target);
      if (edge.names === 'all' || known === 'all') imported.set(target, 'all');
      else {
        const names = known ?? new Set<string>();
        for (const name of edge.names) names.add(name);
        imported.set(target, names);
      }
    }
  return imported;
}

/**
 * Exported names that nothing in the production code takes and that their own module does not use
 * either: dead code that an `export` keeps looking alive, and which only a test can be holding.
 * `scope` is the set of files whose exports are judged; the names of a package entry are the
 * public surface and are listed on purpose elsewhere.
 */
export function unusedExports(
  graph: ProductionGraph,
  scope: (file: string) => boolean,
  entries: ReadonlySet<string>,
): UnusedExport[] {
  const facts = new Map(
    [...graph.files].map(([file, text]): [string, ModuleFacts] => [
      file,
      moduleFacts(file, text),
    ]),
  );
  const imported = importedNames(facts, graph.exportsMap);
  const unused: UnusedExport[] = [];
  for (const [file, fact] of facts) {
    if (!scope(file) || entries.has(file) || imported.get(file) === 'all') continue;
    const taken = imported.get(file);
    const candidates = fact.exports.filter(
      (entry) => !(taken instanceof Set && taken.has(entry.name)),
    );
    if (candidates.length === 0) continue;
    const program = parseSource(file, graph.files.get(file) ?? '');
    for (const { name, local } of candidates)
      if (localUses(program, local) === 0) unused.push({ file, name });
  }
  const key = (entry: UnusedExport) => `${entry.file}#${entry.name}`;
  return unused.sort((a, b) => (key(a) < key(b) ? -1 : 1));
}
