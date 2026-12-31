/*
 * Which TypeScript of a repository its declaration reaches. Pure paths, relative to the repository
 * root: the check reads them from Git, and the gate asks whether a changed file is its business.
 */

/** Read by no scan wherever it lies: somebody else's code, or code a program wrote. */
const NOT_OURS = new Set(['node_modules', 'generated']);
/**
 * What build output is usually called. The name decides only where there is no Git to ask: in a
 * repository output is what Git ignores, and `src/build/` is source like any other folder.
 */
const BUILD_OUTPUT = new Set(['dist', 'build', '.next']);
/** TypeScript somebody wrote: a declaration file describes code that is elsewhere. */
export const ORIGINAL_SOURCE = /(?<!\.d)\.(?:ts|tsx)$/;

export interface SourceDeclaration {
  /** `rules.scan.roots`. */
  readonly roots: readonly string[];
  /** The paths of `rules.scan.outside`. */
  readonly outside: readonly string[];
}

/** Whether a walk of a tree without Git passes a directory of this name over. */
export function isSkippedDirectory(name: string): boolean {
  return NOT_OURS.has(name) || BUILD_OUTPUT.has(name);
}

/** Whether a path Git lists, relative to the root, lies in a directory no scan reads. */
export function inSkippedDirectory(relative: string): boolean {
  return relative.split('/').some((segment) => NOT_OURS.has(segment));
}

export function isUnder(file: string, folder: string): boolean {
  return folder === '.' || file === folder || file.startsWith(`${folder}/`);
}

/** How the declaration treats one source file. */
export type SourcePlacement =
  | { readonly kind: 'declared' }
  /** It lies in the repository root or in a folder that holds a declared one: a tool's config, mostly. */
  | { readonly kind: 'single' }
  /** The highest folder with nothing declared in it, or the file itself where there is none. */
  | { readonly kind: 'undeclared'; readonly folder: string };

export function placeSource(
  file: string,
  { roots, outside }: SourceDeclaration,
): SourcePlacement {
  if ([...roots, ...outside].some((folder) => isUnder(file, folder)))
    return { kind: 'declared' };
  const segments = file.split('/').slice(0, -1);
  const holds = (folders: readonly string[], folder: string) =>
    folders.some((declared) => declared.startsWith(`${folder}/`));
  for (let depth = 1; depth <= segments.length; depth += 1) {
    const folder = segments.slice(0, depth).join('/');
    if (!holds(roots, folder) && !holds(outside, folder))
      return { kind: 'undeclared', folder };
  }
  /* Every folder above it holds something declared. Beside an exception alone it is still unread code. */
  const own = segments.join('/');
  return own === '' || holds(roots, own)
    ? { kind: 'single' }
    : { kind: 'undeclared', folder: file };
}

/** Whether this file is original TypeScript in a folder the repository never declared. */
export function isUndeclaredSource(
  file: string,
  declaration: SourceDeclaration,
): boolean {
  return (
    ORIGINAL_SOURCE.test(file) &&
    !inSkippedDirectory(file) &&
    placeSource(file, declaration).kind === 'undeclared'
  );
}
