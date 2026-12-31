import { z } from 'zod';
import { ReleaseCommandSchema } from './release-command-name.ts';
import { ReleaseStageSchema } from './schema-core.ts';

export const ReleasePlannedStagesSchema = z.array(ReleaseStageSchema);
export type ReleasePlannedStages = z.infer<typeof ReleasePlannedStagesSchema>;

const ReleaseStagePlanInputSchema = z.object({
  command: ReleaseCommandSchema,
  hasActiveRelease: z.boolean(),
  mutationBeforeBuild: z.boolean(),
  contentSelected: z.boolean(),
  /** A selected plan can forbid every database mutation, including seed. */
  databaseImpact: z.boolean().default(true),
  /**
   * Whether this plan names a gate that declared it reads the database.
   *
   * The route is resolved once, before the first stage starts, and a stage that
   * runs without appearing in it is refused — correctly, because a release that
   * did something it never announced is unreadable afterwards. So the answer
   * has to be known here, and it is: the declaration is in the project and the
   * selection is in the plan.
   */
  databaseGatesSelected: z.boolean().default(false),
  /**
   * Whether this project asks the database whether its product data is there.
   *
   * When it does, the seed stage belongs to the route whether or not a release
   * is already active: the two questions — *has anything been deployed here*
   * and *is the data there* — part company exactly when a database is recreated
   * under a live release, and that is the case with no supported path today.
   */
  seedInspectionDeclared: z.boolean().default(false),
});
/* The input side: a caller that never heard of a database gate still compiles. */
type ReleaseStagePlanInput = z.input<typeof ReleaseStagePlanInputSchema>;

/**
 * Whether the seed stage is part of this route at all.
 *
 * When database mutations are selected, `bootstrap` seeds. `auto` seeds on a machine with no release, as it
 * always has — and now also when the project declares a check, because then the
 * *stage* is routed and the *decision* is the database's, which is the only way
 * an empty database under a live release has a path.
 */
function seedIsRouted(input: {
  command: string;
  hasActiveRelease: boolean;
  databaseImpact: boolean;
  seedInspectionDeclared?: boolean | undefined;
}): boolean {
  if (!input.databaseImpact) return false;
  if (input.command === 'bootstrap') return true;
  if (input.command !== 'auto') return false;
  return !input.hasActiveRelease || input.seedInspectionDeclared === true;
}

/** Resolve the complete production route once, before the first stage starts. */
export function resolveReleasePlannedStages(
  raw: ReleaseStagePlanInput,
): ReleasePlannedStages {
  const input = ReleaseStagePlanInputSchema.parse(raw);
  if (input.command === 'verify') return ['verify'];
  if (input.command === 'prewarm') return ['sync', 'prepare'];
  if (input.command === 'rollback') return ['activate', 'verify', 'cleanup'];
  if (input.command === 'rehearse') {
    return ['sync', 'prepare', 'preflight', 'candidate', 'cleanup'];
  }
  if (input.command === 'deploy') {
    const deployStages: ReleasePlannedStages = ['candidate', 'migrate'];
    if (input.databaseGatesSelected) deployStages.push('database-gates');
    deployStages.push('activate', 'verify', 'cleanup');
    return ReleasePlannedStagesSchema.parse(deployStages);
  }

  const stages: ReleasePlannedStages = ['sync', 'prepare'];
  if (input.mutationBeforeBuild) {
    stages.push('migrate');
    if (seedIsRouted(input)) stages.push('seed');
    if (input.contentSelected) stages.push('content');
    if (input.databaseGatesSelected) stages.push('database-gates');
    stages.push('build', 'preflight');
  } else {
    stages.push('preflight');
  }
  if (input.command === 'auto') stages.push('candidate');
  if (!input.mutationBeforeBuild) {
    stages.push('migrate');
    if (seedIsRouted(input)) stages.push('seed');
  }
  /* After every stage that prepares the database, and before anything serves. */
  if (input.databaseGatesSelected && !input.mutationBeforeBuild)
    stages.push('database-gates');
  stages.push('activate', 'verify', 'cleanup');
  return ReleasePlannedStagesSchema.parse(stages);
}
