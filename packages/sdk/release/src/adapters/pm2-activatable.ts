import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { pm2CliEnvironment } from '../supervisor/pm2-home.ts';
import { protectPm2PrivateState } from '../supervisor/pm2-private-state.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { resolvePm2StopPolicies } from './pm2-stop-policy.ts';

/**
 * What PM2 refuses before a release runs its first runtime stage: a home it cannot close before
 * it receives private values — the home is closed here — and a registered predecessor the release
 * will stop whose stop policy it could not honour. The activation asks the same questions again
 * at its own boundary; asked here, the refusal arrives before a build was spent and before a
 * migration has moved the database.
 */
export async function assertPm2Activatable(
  context: ReleaseProcessContext,
  input: { stopping: readonly string[] },
): Promise<void> {
  await protectPm2PrivateState(pm2CliEnvironment());
  const apps = await readApps(context.project);
  const registered = apps
    .map((app) => app.name)
    .filter((name) => input.stopping.includes(name));
  if (registered.length === 0) return;
  await resolvePm2StopPolicies({
    context,
    names: registered,
    snapshots: await snapshots(context, apps),
  });
}
