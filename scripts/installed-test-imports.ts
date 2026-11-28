import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';

/** A test-support module the tests share across packages, and where the installed lane puts its copy. */
export interface SharedTestSupport {
  /** The module in the source tree, absolute and without an extension. */
  source: string;
  /** The module in the consumer, absolute and without an extension. */
  installed: string;
}

/**
 * Rebind the relative imports that reach the shared test-support modules.
 *
 * Packages import them by a path that climbs out of their own test directory to the
 * repository's root `test/`, and the lane copies a package's tests into a consumer where
 * that path leads nowhere. A specifier is judged by where it resolves from the file's
 * original directory, not by its spelling, so every depth of fixture directory is covered.
 */
export function bindSharedTestSupport(
  source: string,
  fromDirectory: string,
  shared: readonly SharedTestSupport[],
): string {
  return source.replace(
    /((?:from\s+|import\s*(?:\(\s*)?)(['"]))(\.{1,2}\/[^'"]+)\2/g,
    (match, prefix, quote, specifier) => {
      const resolved = path.resolve(fromDirectory, specifier).replace(/\.ts$/u, '');
      const support = shared.find((candidate) => candidate.source === resolved);
      return support ? `${prefix}${support.installed}${quote}` : match;
    },
  );
}

/** An author's library source directory and the corresponding emitted directory in the archive. */
export interface InstalledSourceRoot {
  source: string;
  installed: string;
}

/**
 * Rebind a library import by its original resolved location, never by its `../` depth.
 *
 * A Release test can import both its own domain source and the owning SDK's source.
 * Only declared directory roots are redirected; sibling roots and unrelated fixtures
 * retain their specifier. Filesystem path literals are not module imports.
 */
export function bindInstalledTestImports(
  source: string,
  fromDirectory: string,
  roots: readonly InstalledSourceRoot[],
): string {
  if (
    !path.isAbsolute(fromDirectory) ||
    roots.some(
      (root) => !path.isAbsolute(root.source) || !path.isAbsolute(root.installed),
    )
  )
    throw new Error(
      'Installed import mappings require absolute source and archive roots',
    );
  const ordered = [...roots].sort(
    (left, right) => right.source.length - left.source.length,
  );
  return source.replace(
    /((?:from\s+|import\s*(?:\(\s*)?|Bun\.resolveSync\s*\(\s*)(['"]))(\.{1,2}\/[^'"]+)\2/g,
    (match, prefix, quote, specifier) => {
      const resolved = path.resolve(fromDirectory, specifier);
      const root = ordered.find((candidate) => {
        const relative = path.relative(candidate.source, resolved);
        return (
          relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative)
        );
      });
      if (!root) return match;
      const target = path.relative(root.source, resolved) || 'index.ts';
      const extension = path.extname(target);
      const directory =
        !extension &&
        statSync(path.join(root.installed, target), {
          throwIfNoEntry: false,
        })?.isDirectory();
      const runtimeTarget =
        !extension || extension === '.ts'
          ? `${target.replace(/\.ts$/u, '')}${directory ? '/index' : ''}.js`
          : target;
      const installed = path.join(root.installed, runtimeTarget);
      const present = lstatSync(installed, { throwIfNoEntry: false });
      if (!present)
        throw new Error(
          `Installed product module missing: ${installed} (from ${specifier})`,
        );
      if (!present.isFile())
        throw new Error(`Installed product module is not a regular file: ${installed}`);
      return `${prefix}${installed}${quote}`;
    },
  );
}
