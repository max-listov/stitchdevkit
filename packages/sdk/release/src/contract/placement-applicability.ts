import { z } from 'zod';
import {
  ReleaseObservationIdentitySchema,
  resolveReleaseObservationIdentity,
} from './observation.ts';
import type { ReleaseProject } from './project.ts';

/**
 * Why a half of an application's placement does not exist.
 *
 * A reason and nothing else: the half is either declared where it lives — port names in
 * `environmentNames.ports` or a site's port, route roles in `runtimeManifest.routes` — or it
 * is declared absent here, in words a reader of the fleet can check against the product. An
 * empty place reads as "forgotten", which is the reading this exists to remove.
 */
export const NotApplicableReasonSchema = z.string().trim().min(1).max(500);

/** The halves of the placement the passport declares absent, with their reasons. */
export const PlacementNotApplicableSchema = z.strictObject({
  ports: NotApplicableReasonSchema.optional(),
  routes: NotApplicableReasonSchema.optional(),
});
export type PlacementNotApplicable = z.infer<typeof PlacementNotApplicableSchema>;

const HALVES = {
  ports: {
    declared:
      '`environmentNames.ports` or a placed `domain.sites[]` entry in `.passport.json`',
    exempt: '`domain.placement.ports.notApplicable`',
  },
  routes: {
    declared:
      '`runtimeManifest.routes` or a placed `domain.sites[]` entry in `.passport.json`',
    exempt: '`domain.placement.routes.notApplicable`',
  },
} satisfies Record<keyof PlacementNotApplicable, { declared: string; exempt: string }>;

/**
 * Every half of the placement is declared or declared absent, never both and never neither.
 *
 * Asked of a new candidate before the node issues it anything, and by `release:check` before
 * the tag: an application whose passport leaves a half empty would reach the node's reads as
 * a deployment with no ports or no domains, and nobody could tell a bot on long polling from
 * a webhook somebody forgot to declare.
 */
export function assertPlacementComplete(input: {
  declared: Record<keyof PlacementNotApplicable, boolean>;
  notApplicable: PlacementNotApplicable;
}): void {
  const problems: string[] = [];
  for (const half of ['ports', 'routes'] satisfies (keyof PlacementNotApplicable)[]) {
    const reason = input.notApplicable[half];
    if (input.declared[half] && reason !== undefined)
      problems.push(
        `${half} are declared in ${HALVES[half].declared} and ${HALVES[half].exempt} says they do not apply ("${reason}"); keep the one that is true`,
      );
    if (!input.declared[half] && reason === undefined)
      problems.push(
        `no ${half} are declared and the passport does not say they do not apply: declare them in ${HALVES[half].declared}, or write the reason in ${HALVES[half].exempt}`,
      );
  }
  if (problems.length > 0)
    throw new Error(`application-passport-incomplete: ${problems.join('; ')}`);
}

/** A deployment a node read names as having no ports or no routes, with its reason. */
export const NotApplicableDeploymentSchema = z.strictObject({
  identity: ReleaseObservationIdentitySchema,
  reason: NotApplicableReasonSchema,
});
export type NotApplicableDeployment = z.infer<typeof NotApplicableDeploymentSchema>;

/**
 * The same judgement asked of a release project and the passport of its commit.
 *
 * Only a project with a runtime manifest has a placement: it is what the node registers as a
 * deployment, and a release without one leaves no row whose ports or routes anybody reads. A
 * placed site of this deployment's environment is a port and a route at once — a name that
 * answers on a listener — as the passport's owner reads it.
 */
export function assertReleasePlacementComplete(input: {
  project: ReleaseProject;
  placements: readonly { environment: string; port: number | null }[];
  notApplicable: PlacementNotApplicable;
}): void {
  const declaration = input.project.runtimeManifest;
  if (!declaration) return;
  const environment = resolveReleaseObservationIdentity(input.project)?.environment;
  const here = input.placements.filter((site) => site.environment === environment);
  assertPlacementComplete({
    declared: {
      /* A role of files is placed on a name and on no port: it is a route and not a port. */
      ports:
        (input.project.environmentNames?.ports.length ?? 0) > 0 ||
        here.some((site) => site.port !== null),
      routes: declaration.routes.length > 0 || here.length > 0,
    },
    notApplicable: input.notApplicable,
  });
}
