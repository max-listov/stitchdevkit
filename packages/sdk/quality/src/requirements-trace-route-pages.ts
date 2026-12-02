import { readdir } from 'node:fs/promises';

/**
 * A Next route group is a directory in parentheses, `(site)`, that organises files without
 * entering the address. An interception segment also starts with a parenthesis but names a
 * level, `(.)`, `(..)`, `(...)`, and a parallel route is a slot, `@modal`; neither is a group.
 */
const ROUTE_GROUP = /^\((?!\.)[^()/]+\)$/;

/**
 * The page files of a Next `app` directory keyed by the path their address resolves to: route
 * groups are removed, so `(site)/about/page.tsx` answers `about/page.tsx`. Two files that resolve
 * to one path are a conflict Next refuses to build, named with the files themselves.
 */
export function routePagesOf(listing: readonly string[]): {
  pages: Set<string>;
  conflicts: string[];
} {
  const owners = new Map<string, string[]>();
  for (const file of listing) {
    const posix = file.split(/[\\/]/).join('/');
    if (posix !== 'page.tsx' && !posix.endsWith('/page.tsx')) continue;
    const resolved = posix
      .split('/')
      .filter((segment) => !ROUTE_GROUP.test(segment))
      .join('/');
    owners.set(resolved, [...(owners.get(resolved) ?? []), posix]);
  }
  const conflicts = [...owners.entries()]
    .filter(([, files]) => files.length > 1)
    .map(
      ([resolved, files]) =>
        `${resolved} is served by ${files.length} pages in different route groups: ${files.sort().join(', ')}`,
    )
    .sort();
  return { pages: new Set(owners.keys()), conflicts };
}

/** The page files under a declared `routes.pages` directory, read recursively. */
export async function readRoutePages(directory: string): Promise<{
  pages: Set<string>;
  conflicts: string[];
}> {
  return routePagesOf(await readdir(directory, { recursive: true }));
}
