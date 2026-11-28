import type { AdapterMigrationSafety } from '../contract/database-adapters.ts';

/** How the engine takes a release's pending migrations: the old way, online, or in maintenance. */
export type DatabaseDeploymentStrategy = 'legacy' | 'online' | 'maintenance';

/**
 * The decision the engine makes from the pending migrations and what is known of their safety.
 *
 * Public because a project that owns migrations asks it in its own tests whether they will get
 * the strategy it expects, and the alternative was importing the engine's internal file by its
 * path inside the installed package, which no declaration describes and any move breaks. The
 * engine calls this same function, so the answer a test gets is the answer a release acts on.
 * A pending migration with no classification beside classified ones is a refusal, not a guess.
 */
export function databaseDeploymentStrategy(
  pending: string[],
  safety: AdapterMigrationSafety[],
): DatabaseDeploymentStrategy {
  if (pending.length === 0) return 'online';
  const compatibilities = safety.map(
    (item) => item.compatibility ?? 'legacy-undetermined',
  );
  if (compatibilities.length === 0) return 'legacy';
  if (compatibilities.includes('legacy-undetermined')) {
    if (compatibilities.some((item) => item !== 'legacy-undetermined')) {
      throw new Error(
        'Migration compatibility evidence is incomplete; every pending migration must be classified',
      );
    }
    return 'legacy';
  }
  return compatibilities.includes('maintenance-required') ? 'maintenance' : 'online';
}
