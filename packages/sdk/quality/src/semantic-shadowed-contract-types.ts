import { lineOf, snippetAt } from './semantic-ast.ts';
import { attachedComments } from './semantic-attached-comments.ts';
import type { WorkspaceModuleFinding } from './semantic-unused-exports.ts';
import {
  DECLARATION_FILE,
  type RepositoryPackage,
  type WorkspaceModules,
} from './semantic-workspace-modules.ts';

/** The marker that keeps a type of the same name on purpose: `// shadowed-contract-type: <reason>`. */
const SHADOWED_MARKER = /^[\s*]*shadowed-contract-type\s*:\s*\S/;

/**
 * Types a module declares under a name a package of the same workspace publishes, while the
 * module's own package depends on that one: a second copy of a contract that the two sides will
 * edit apart. A declaration inside the publishing package itself is its own business.
 */
export function findShadowedContractTypes(
  workspace: WorkspaceModules,
  files: readonly string[],
): { shadowed: WorkspaceModuleFinding[]; idleExemptions: WorkspaceModuleFinding[] } {
  const published = new Map<string, Set<string>>();
  /** The specifier `item` publishes `name` under, if it publishes it at all. */
  const publisherOf = (item: RepositoryPackage, name: string): string | undefined => {
    for (const [file, specifier] of item.importPaths) {
      let names = published.get(file);
      if (names === undefined) {
        names = workspace.publishedNames([file]);
        published.set(file, names);
      }
      if (names.has(name)) return specifier;
    }
    return undefined;
  };
  const shadowed: WorkspaceModuleFinding[] = [];
  const idleExemptions: WorkspaceModuleFinding[] = [];
  for (const file of files) {
    /* A declaration file describes what exists elsewhere; only its imports are read. */
    if (DECLARATION_FILE.test(file)) continue;
    const module = workspace.module(file);
    const owner = workspace.owner(file);
    if (!module || !owner) continue;
    const markers = module.comments.filter((comment) =>
      SHADOWED_MARKER.test(comment.value),
    );
    const excused = new Set<number>();
    for (const { name, node } of module.typeDeclarations) {
      let publisher: string | undefined;
      for (const dependency of owner.dependencies) {
        const target = workspace.dependencyPackage(file, dependency);
        publisher = target ? publisherOf(target, name) : undefined;
        if (publisher !== undefined) break;
      }
      if (publisher === undefined) continue;
      const start = node.start ?? 0;
      const excuse = attachedComments(module.source, markers, start, node.end ?? start);
      for (const comment of excuse) excused.add(comment.start);
      if (excuse.length === 0)
        shadowed.push({
          file,
          line: lineOf(module.source, start),
          snippet: snippetAt(module.source, start, node.end ?? start),
          detail: `"${name}" is declared here, and ${publisher}, a workspace package this one depends on, publishes it: import it from ${publisher} instead of keeping a second copy, or keep this one with // shadowed-contract-type: <reason>.`,
        });
    }
    for (const comment of markers)
      if (!excused.has(comment.start))
        idleExemptions.push({
          file,
          line: lineOf(module.source, comment.start),
          snippet: snippetAt(module.source, comment.start, comment.end),
          detail: 'This // shadowed-contract-type: reason excuses no type: remove it.',
        });
  }
  return { shadowed, idleExemptions };
}
