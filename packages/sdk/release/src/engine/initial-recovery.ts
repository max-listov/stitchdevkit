import { lstat, unlink } from 'node:fs/promises';
import { createReleaseLayout, getActiveReleaseSha } from './layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { releaseProcessContextFor } from './release-process-context.ts';
import { restoreActivationRoutes } from './stages/activate-routes.ts';

export async function recoverInitialRelease(options: ReleaseOptions): Promise<boolean> {
  const recover = options.project.processSupervisor.recoverInitial;
  if (!recover) return false;
  const layout = createReleaseLayout(options);
  const active = await getActiveReleaseSha(layout);
  if (active && active !== options.sha)
    throw new Error('Initial recovery refuses a different active generation');
  const recovered = await recover(releaseProcessContextFor(options));
  if (!recovered) return false;
  const metadata = await readReleaseMetadata(layout);
  await restoreActivationRoutes({
    checkpoints: metadata.routeCheckpoints ?? [],
    ...(options.nodeProfileFile ? { profileFile: options.nodeProfileFile } : {}),
  });
  if (active) {
    if (!(await lstat(layout.currentLink)).isSymbolicLink())
      throw new Error('Initial recovery current is not a symlink');
    await unlink(layout.currentLink);
  }
  await writeReleaseMetadata(layout, { ...metadata, processActivationIntent: null });
  return true;
}
