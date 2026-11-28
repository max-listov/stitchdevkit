import path from 'node:path';
import { readHostAppsCatalog } from './catalog.ts';
import type { HostAppsProfile } from './profile.ts';

/**
 * A Linux node with declared deployments must read them through the catalog.
 *
 * Transitional discovery is a bootstrap authority for a node whose catalog is
 * empty. Once a deployment is registered, keeping discovery as the primary
 * mode bypasses desired state and manufactures a second set of identities for
 * processes the catalog already names.
 */
export async function catalogRequiresProfileAdoption(input: {
  platform: NodeJS.Platform;
  preserved: HostAppsProfile | undefined;
  requestedMode: HostAppsProfile['mode'] | undefined;
  stateRoot: string;
}): Promise<boolean> {
  if (
    input.platform === 'darwin' ||
    input.requestedMode !== undefined ||
    input.preserved?.mode !== 'pm2'
  ) {
    return false;
  }
  const catalog = await readHostAppsCatalog(path.join(input.stateRoot, 'catalog.json'));
  return catalog.deployments.length > 0;
}

/** A typed health fact used by the installed reader before adoption completes. */
export async function pm2ProfileBypassesCatalog(
  profile: HostAppsProfile,
): Promise<boolean> {
  if (profile.mode !== 'pm2') return false;
  const catalog = await readHostAppsCatalog(path.join(profile.stateRoot, 'catalog.json'));
  return catalog.deployments.length > 0;
}
