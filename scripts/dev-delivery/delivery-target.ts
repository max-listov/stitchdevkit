import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { readHostAppsProfile } from '../../packages/sdk/release/src/host-apps/profile.ts';
import { type NodeZone, readNodeZone } from '../../packages/sdk/release/src/node/zone.ts';
import { isMissing } from '../../packages/sdk/src/fs-presence.ts';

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

/**
 * Refuse a delivery that could not write one of the folders it needs, before it writes any of them.
 *
 * A folder that is not there yet is judged by the nearest one above it, where it would be made. A dry
 * run asks the same, so it does not promise what the delivery would then refuse.
 */
export async function assertDeliveryFoldersWritable(
  folders: readonly string[],
): Promise<void> {
  // tolerates: whatever hides a folder is found in the one above it, which is judged instead.
  const at = (place: string) => stat(place).catch(() => null);
  for (const folder of folders) {
    let place = path.resolve(folder);
    let found = await at(place);
    while (found === null && place !== path.dirname(place)) {
      place = path.dirname(place);
      found = await at(place);
    }
    const reason = found?.isDirectory()
      ? await access(place, constants.W_OK | constants.X_OK).then(
          () => null,
          (error: Error) => error.message,
        )
      : `${place} is not a directory`;
    if (reason !== null)
      throw new Error(
        `dev-delivery-folder-not-writable: ${folder} cannot be written by this account (${reason}); nothing was changed`,
      );
  }
}
