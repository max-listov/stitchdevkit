import type { DevStandParkingPolicy } from '../settings/contract.ts';
import { NodeSettingsRefusal, readNodeSettings } from '../settings/node-settings.ts';
import { DevStandError } from './errors.ts';

/** When this node puts stands to sleep and which it never does, or `null` when it sets nothing. */
export function readDevStandParkingPolicy(
  settingsDirectory: string,
): DevStandParkingPolicy | null {
  try {
    return (
      readNodeSettings(settingsDirectory, (settings) => settings['stand-parking']) ?? null
    );
  } catch (error) {
    if (!(error instanceof NodeSettingsRefusal)) throw error;
    throw new DevStandError('policy-unreadable', error.message, { cause: error });
  }
}
