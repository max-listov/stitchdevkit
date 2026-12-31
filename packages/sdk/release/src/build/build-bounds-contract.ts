import { z } from 'zod';

/**
 * What a build is allowed to depend on, and what happens to a dependency nobody
 * declared.
 *
 * The rule this file exists to enforce is simple and was previously only a
 * sentence: an undeclared input is a refusal, not a silent dependency. The only
 * way to make that true is to *deny the input and let the build fail* — a list
 * of promises proves nothing, because a build that quietly reaches the network
 * looks exactly like one that does not until the day the network is gone.
 *
 * So the vocabulary here contains exactly the bounds this program can actually
 * impose. `environment` is imposed by giving the build declared names and
 * nothing else; `network` by running it in a network namespace that has no
 * route out. Clock, toolchain and the rest of the filesystem are *not* in the
 * vocabulary, and that is deliberate: a project cannot declare a bound we would
 * not keep, so it cannot come to rely on one. They stay named in
 * `BUILD_UNBOUNDED`, where a reader meets them as facts rather than promises.
 */
export const BuildBoundSchema = z.enum(['environment', 'network']);
export type BuildBound = z.infer<typeof BuildBoundSchema>;

/** Everything a hermetic project may ask for, in the order a verdict prints them. */
export const BUILD_BOUND_VOCABULARY: readonly BuildBound[] = ['environment', 'network'];

/**
 * What a hermetic project gets when it declares nothing.
 *
 * The environment only. Imposing the network bound on a project that never
 * asked for it would be the mirror of the defect this file exists to remove —
 * changing what a build may do without the build saying so — and a bound
 * arriving by upgrade breaks the builds that quietly relied on the network
 * while telling them nothing about why. A project that wants it names it, and
 * a project that does not gets the network printed as unbounded in its own
 * verdict: stated in the open, not assumed in either direction.
 */
export const DEFAULT_HERMETIC_BUILD_BOUNDS: readonly BuildBound[] = ['environment'];
