import path from 'node:path';
import {
  type AstNode,
  child,
  children,
  identifierName,
  parseSource,
  stringValue,
} from './source-syntax.ts';

/*
 * The names a module exposes, in every form an export is written, with `export *` followed to the
 * module it names: a consumer imports the name whichever way the entry gathered it, so the list of
 * a public subpath is the names a consumer can import and not the lines of the entry file.
 */

function exportedName(node: AstNode | null): string | null {
  return node === null ? null : (identifierName(node) ?? stringValue(node));
}

function declaredNames(declaration: AstNode): string[] {
  if (declaration.type === 'VariableDeclaration')
    return children(declaration, 'declarations').flatMap((entry) =>
      bindings(child(entry, 'id')),
    );
  const id = child(declaration, 'id');
  return id === null ? [] : [exportedName(id) ?? ''];
}

function bindings(pattern: AstNode | null): string[] {
  if (pattern === null) return [];
  if (pattern.type === 'Identifier') return [identifierName(pattern) ?? ''];
  if (pattern.type === 'ObjectPattern')
    return children(pattern, 'properties').flatMap((property) =>
      bindings(child(property, 'value') ?? child(property, 'argument')),
    );
  if (pattern.type === 'ArrayPattern')
    return children(pattern, 'elements').flatMap(bindings);
  if (pattern.type === 'AssignmentPattern') return bindings(child(pattern, 'left'));
  return [];
}

function resolveRelative(from: string, specifier: string): string {
  return path.posix
    .normalize(path.posix.join(path.posix.dirname(from), specifier))
    .replace(/\.js$/u, '.ts');
}

/**
 * The names `file` exposes, sorted. `texts` holds the source of every module that may be named;
 * a module it does not hold is an error, because a name that cannot be read cannot be listed.
 */
export function exposedNames(file: string, texts: ReadonlyMap<string, string>): string[] {
  const names = new Set<string>();
  const visit = (current: string, seen: Set<string>) => {
    if (seen.has(current)) return;
    seen.add(current);
    const text = texts.get(current);
    if (text === undefined)
      throw new Error(`${current} is named by an export * and was not read`);
    for (const statement of children(parseSource(current, text), 'body')) {
      if (statement.type === 'ExportDefaultDeclaration') names.add('default');
      else if (statement.type === 'ExportAllDeclaration') {
        const source = stringValue(child(statement, 'source')) ?? '';
        const alias = exportedName(child(statement, 'exported'));
        if (alias !== null) names.add(alias);
        else if (source.startsWith('.')) visit(resolveRelative(current, source), seen);
        else
          throw new Error(
            `${current} gathers names with export * from the dependency ${source}`,
          );
      } else if (statement.type === 'ExportNamedDeclaration') {
        const declaration = child(statement, 'declaration');
        if (declaration !== null)
          for (const name of declaredNames(declaration)) names.add(name);
        for (const specifier of children(statement, 'specifiers'))
          names.add(exportedName(child(specifier, 'exported')) ?? '');
      }
    }
  };
  visit(file, new Set());
  return [...names].sort();
}

/** The names a consumer can import from each subpath of a group: export key -> sorted names. */
export type SubpathNames = Readonly<Record<string, readonly string[]>>;

/** What is wrong between the names a subpath exposes and its list. */
export function inspectNames(
  exposed: readonly string[],
  listed: readonly string[],
): string[] {
  const exposedSet = new Set(exposed);
  const listedSet = new Set(listed);
  return [
    ...exposed
      .filter((name) => !listedSet.has(name))
      .map(
        (name) =>
          `${name} is exposed and not in the list: add it, as the deliberate change it is`,
      ),
    ...listed
      .filter((name) => !exposedSet.has(name))
      .map(
        (name) =>
          `${name} is in the list and not exposed: remove it, as the deliberate change it is`,
      ),
    ...(listed.length === listedSet.size ? [] : ['the list names a name twice']),
  ];
}
