import { z } from 'zod';

/**
 * How a deployment gets its bytes.
 *
 * A leaf on purpose: the deployment declaration names the mode and so does the
 * project, and both of those are read while the contract schemas are still
 * being evaluated. Anything heavier here — the bound machinery, the artifact
 * verdict — would make the import graph a cycle and leave one of the two
 * schemas undefined at the moment the other one reads it.
 */
export const BuildModeSchema = z.enum(['portable-artifact', 'build-in-place']);
export type BuildMode = z.infer<typeof BuildModeSchema>;

/**
 * `build-in-place` is a supported mode, not a waiting room.
 *
 * A build that reads a database to pre-render its pages cannot run anywhere but
 * the machine that has the database, and no amount of moving the environment
 * out changes that — the contents of a database are not a value of place. Such
 * a project loses nothing the node offers: the same reservations, the same
 * observation, the same retirement. What it does not get is a claim about its
 * bytes, so the boundary is written down instead of implied.
 *
 * The word `legacy` used to stand where `bound-to-this-node` now does. It was
 * wrong twice: it promised a removal nobody had planned, and it told a project
 * whose build honestly depends on its machine that it was doing something
 * temporary.
 */
export const BUILD_IN_PLACE_BOUNDARY: readonly string[] = [
  'the artifact is valid only for the deployment it was built on',
  'evidence covers the bytes on that deployment and no others',
  'a second deployment of the same revision builds again and proves again',
  'release identity still compares the code; it does not promise the bytes match',
];

/**
 * Where the bytes are built.
 *
 * `node` is where they always were: the source travels and the node that will serve it builds.
 * `producer` builds on the machine that runs the deploy — a clean checkout of the exact commit,
 * installed, built and gated there — and the node receives the bytes and builds nothing. It is
 * what a project needs when its build reads what a node does not have: media kept in Git LFS, a
 * toolchain only the producer carries. Only a transferable build can be built elsewhere, so
 * `producer` is admitted with `portable-artifact` alone.
 */
export const BuildSiteSchema = z.enum(['node', 'producer']);

/**
 * The deployment's answer wins over the project's.
 *
 * Portability is not a property of source alone. One repository is built once
 * and transferred to a machine that only serves, and built in place on the
 * machine that holds the data it renders from — same bytes of source, two
 * honest answers. The project states the one it is usually released under and
 * a deployment overrides it where that is untrue.
 */
export function resolveBuildMode(project: {
  buildMode: BuildMode;
  deployment?: { buildMode?: BuildMode | undefined } | undefined;
}): BuildMode {
  return project.deployment?.buildMode ?? project.buildMode;
}
