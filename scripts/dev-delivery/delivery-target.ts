import { isMissing } from 'stitchdevkit';
import { readHostAppsProfile } from '../../packages/sdk/release/src/host-apps/profile.ts';
import { type NodeZone, readNodeZone } from '../../packages/sdk/release/src/node/zone.ts';

/**
 * Fail-closed guardrails for working-tree dev delivery: the machine must carry a valid zone mark
 * (`inner` or `outer`; a missing or invalid mark is refused), and a production profile needs
 * `--allow-production`.
 */
export async function assertDevDeliveryTarget(input: {
  targetRoot: string;
  profileFile: string;
  allowProduction: boolean;
}): Promise<{ zone: NodeZone; environment: string | null }> {
  const { zone } = await readNodeZone({ targetRoot: input.targetRoot });
  const profile = await readHostAppsProfile({ profileFile: input.profileFile }).catch(
    (error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    },
  );
  if (profile?.environment === 'production' && !input.allowProduction) {
    throw new Error(
      'dev-delivery-production-refused: node profile declares environment=production; pass --allow-production alongside --confirm',
    );
  }
  return { zone, environment: profile?.environment ?? null };
}
