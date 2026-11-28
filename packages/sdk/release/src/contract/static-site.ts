import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { ReleaseProject } from './project.ts';
import { RoutePathPrefixSchema } from './route-path-prefix.ts';

/**
 * A path inside a release that reaches a server's configuration: plain segments and nothing else.
 *
 * Every character here is one a file name needs and none is one a server reads: no `$`, which
 * would make the path a variable of the server and let a request choose the directory, no
 * whitespace, quote or brace, and no segment that leaves the release. The declaration is refused
 * here, where its author reads the refusal, and the node holds the same line again before it
 * renders anything.
 */
const ServedPathSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/,
    'a served path is plain segments of letters, digits, dot, dash and underscore, inside the release',
  );

/** The supervisor of a project that runs nothing: its release is files a node serves. */
export const STATIC_SUPERVISOR_ID = 'static';

/**
 * How a directory of a release is served, as properties and never as configuration.
 *
 * A site of ready files needs four things of the server in front of it, and each is a fact about
 * the site: which directory is the site, whether a page answers without its `.html`, which
 * prefixes hold files named after their content, and which page answers an address that is not
 * there. The node turns them into its own configuration; a declaration that carried a server
 * directive would make the repository the author of the node's server again, so the object is
 * strict and holds nothing a directive fits in.
 */
export const StaticServingSchema = z.strictObject({
  /** The directory of the release that is the site, as the build leaves it. */
  root: ServedPathSchema,
  /**
   * `/about` answers with `about.html` or `about/index.html`, and `/about.html` redirects to
   * `/about`: one address per page.
   */
  cleanUrls: z.boolean().default(false),
  /**
   * Prefixes whose files are named after their content, so a browser may keep them for good.
   * Every other file is revalidated on each request: an activation changes it under one name.
   */
  immutablePrefixes: z
    .array(
      RoutePathPrefixSchema.refine((prefix) => prefix !== '/' && prefix.endsWith('/'), {
        error:
          'an immutable prefix is a directory below the site root, written with its trailing slash',
      }),
    )
    .max(16)
    .default([]),
  /** The page of the site that answers an address it does not hold, with status 404. */
  notFoundPage: ServedPathSchema.optional(),
});
export type StaticServing = z.infer<typeof StaticServingSchema>;

/** How a project's site of files is served: its one `static` target's serving, or null for none. */
export function staticServingOf(
  project: Pick<ReleaseProject, 'runtimeManifest'>,
): StaticServing | null {
  const target = project.runtimeManifest?.targets.find((one) => one.kind === 'static');
  return target?.kind === 'static' ? target.serving : null;
}

/** The canonical release link of a deployment, under its runtime root. */
export const RELEASE_CURRENT_LINK = 'current';

/**
 * The directory a node serves for a deployment: the directory of whichever release the canonical
 * link names. Through the link and never a release by its SHA, so an activation changes what is
 * served by switching the link and the server's configuration stays as it is.
 */
export function servedDirectory(runtimeRoot: string, serving: { root: string }): string {
  return [runtimeRoot.replace(/\/+$/, ''), RELEASE_CURRENT_LINK, serving.root].join('/');
}

/**
 * A served directory as the URL a route's destination is compared by: encoded as a URL, so a
 * directory named with a space, `%` or `#` reads back as itself (`fileURLToPath`).
 */
export function servedDirectoryUrl(directory: string): string {
  return pathToFileURL(directory).href;
}
