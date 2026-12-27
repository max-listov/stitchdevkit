import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';

/**
 * The cache roots a build directory may live under when it is not inside its project: the user's
 * cache (`$XDG_CACHE_HOME`, else `~/.cache`) and, on macOS, `~/Library/Caches`.
 *
 * A native build keeps its output outside the checkout on purpose: a Rust `target` of 19 GiB
 * linked from `packages/desktop/src-tauri/target` to `~/.cache/<project>-target.noindex` keeps the
 * checkout light and out of Spotlight and file watchers. Its quota is the same promise, so the link
 * is followed — but only into a place that is a cache by its owner's convention, because a quota
 * removes whole entries of whatever directory it is pointed at.
 */
// program-folder: the caches of every program of the account, not the one of DevKit.
export function userCacheRoots(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
  home: string = homedir(),
): string[] {
  const xdg = environment.XDG_CACHE_HOME;
  const roots = [
    xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.cache'),
    path.join(home, 'Library/Caches'),
  ];
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

type BuildDirectoryTarget =
  | { status: 'absent'; path: string }
  | { status: 'resolved'; path: string }
  | { status: 'refused'; path: string; reason: string };

const inside = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

/**
 * Where a declared build directory really is, and whether its quota may act there.
 *
 * The declaration names a path inside the project; when that path is a link, the directory it
 * reaches is what is measured and trimmed. That directory must be inside the project or strictly
 * below one of the cache roots: a link to `/`, to the home directory, to a cache root itself or to
 * anywhere else is refused by name, and nothing there is measured or removed.
 */
export async function resolveBuildDirectory(input: {
  root: string;
  declared: string;
  cacheRoots: readonly string[];
}): Promise<BuildDirectoryTarget> {
  const declared = path.join(input.root, input.declared);
  const target = await orNullWhenAbsent(() => realpath(declared));
  if (target === null) return { status: 'absent', path: declared };
  const root = (await orNullWhenAbsent(() => realpath(input.root))) ?? input.root;
  if (inside(root, target)) return { status: 'resolved', path: target };
  const roots = await Promise.all(
    input.cacheRoots.map(
      async (cache) => (await orNullWhenAbsent(() => realpath(cache))) ?? cache,
    ),
  );
  if (roots.some((cache) => inside(cache, target)))
    return { status: 'resolved', path: target };
  return {
    status: 'refused',
    path: target,
    reason: `build-directory-outside-allowed-roots: ${input.declared} of ${input.root} leads to ${target}, which is neither inside the project nor below a cache root (${roots.join(', ')}); its quota does not act there`,
  };
}
