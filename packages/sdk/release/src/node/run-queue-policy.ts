import path from 'node:path';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../../src/node-target-root.ts';
import type { RunProgressVisibility } from '../../../src/run-progress-contract.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { readNodeProfileStateRoot } from './profile-state-root.ts';
import { readNodeSettings } from './settings/node-settings.ts';
import { accountStateDirectory } from './settings/places.ts';

/** The queue of a node that keeps no budget: runs take places by file locks alone. */
export interface NodeRunQueuePolicy {
  concurrentRuns: number;
  stateRoot: string;
  policyDirectory: string;
  visibility: RunProgressVisibility;
}

/**
 * The queue this node keeps by the setting `places`, or `null` on a node that names no number.
 *
 * It lies in the folder the setting `queue-folder` names; else in the state folder of the account the
 * settings belong to; else in the state root of the node's profile. A run that must not reach the
 * machine it is on (`DEVKIT_REFUSE_REAL_NODE_ROOT=1`) and names no node has no queue.
 */
export async function readNodeRunQueuePolicy(
  profileFile?: string,
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): Promise<NodeRunQueuePolicy | null> {
  if (
    profileFile === undefined &&
    environment[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1' &&
    environment[NODE_ROOT_ENVIRONMENT] === undefined
  )
    return null;
  const resolved = await resolveHostAppsProfileFile(profileFile ? { profileFile } : {});
  const policyDirectory = path.dirname(resolved);
  const { places, folder } = readNodeSettings(policyDirectory, (settings) => ({
    places: settings.places,
    folder: settings['queue-folder'],
  }));
  if (places === undefined) return null;
  return {
    concurrentRuns: places,
    stateRoot:
      folder ??
      accountStateDirectory(policyDirectory) ??
      (await readNodeProfileStateRoot(resolved)) ??
      policyDirectory,
    policyDirectory,
    visibility: process.platform === 'darwin' ? 'private' : 'group',
  };
}
