import type { ReleaseOptions } from './options-schema.ts';
import { readReleasePrivateEnvironment } from './release-binding.ts';
import { migrateRelease as migrateStage } from './stages/migrate.ts';

/**
 * Exercise the production migration boundary without a caller-supplied sealed transition. The
 * private file is read once here, as a release run reads it in its first runtime stage.
 */
export async function migrateRelease(options: ReleaseOptions) {
  return migrateStage(options, await readReleasePrivateEnvironment(options));
}
