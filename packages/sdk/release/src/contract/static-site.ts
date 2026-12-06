import { pathToFileURL } from 'node:url';
import type { ReleaseProject } from './project.ts';
import type { RuntimeRoute } from './routing.ts';
import { type StaticServing, servedDirectory } from './static-site-contract.ts';

/** How a project's site of files is served: its one `static` target's serving, or null for none. */
export function staticServingOf(
  project: Pick<ReleaseProject, 'runtimeManifest'>,
): StaticServing | null {
  const target = project.runtimeManifest?.targets.find((one) => one.kind === 'static');
  return target?.kind === 'static' ? target.serving : null;
}

/**
 * A served directory as the URL a route's destination is compared by: encoded as a URL, so a
 * directory named with a space, `%` or `#` reads back as itself (`fileURLToPath`).
 */
export function servedDirectoryUrl(directory: string): string {
  return pathToFileURL(directory).href;
}

/**
 * Where a sealed route leads on the node that holds its deployment at `runtimeRoot`, as one URL:
 * the loopback upstream, or the directory the node serves.
 */
export function runtimeRouteDestination(
  route: RuntimeRoute,
  runtimeRoot: string,
): string {
  if (route.serving)
    return servedDirectoryUrl(servedDirectory(runtimeRoot, route.serving));
  if (route.upstream === undefined) throw new Error(`route ${route.id} leads nowhere`);
  return route.upstream;
}
