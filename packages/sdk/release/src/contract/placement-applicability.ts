import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from './observation.ts';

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

/** Why a release of files alone has no port: it is told from its targets, so no passport repeats it. */
const FILES_LISTEN_ON_NOTHING =
  'the release is files the web server of the node reads, and nothing in it listens on a port';

/** The absences a release has: those its passport gives a reason for, and the one its targets show. */
export function placementAbsences(input: {
  targets: readonly { kind: string }[];
  declared: PlacementNotApplicable;
}): PlacementNotApplicable {
  const filesAlone =
    input.targets.length > 0 && input.targets.every(({ kind }) => kind === 'static');
  return filesAlone
    ? { ports: FILES_LISTEN_ON_NOTHING, ...input.declared }
    : input.declared;
}

const HALVES = {
  ports: {
    declared: '`environmentNames.ports`, each issued a port by the node',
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
