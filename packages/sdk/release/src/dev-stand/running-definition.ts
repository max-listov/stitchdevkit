import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { DevStandSystemdUnitSnapshot } from './host-driver.ts';

/**
 * Whether a systemd unit's process started before its unit file last changed, so it runs an earlier
 * definition than the file holds. DevKit writes a unit file only when its contents change, and systemd
 * says when the process started to the second, so a change within the same second is not one.
 */
export async function runsEarlierUnitDefinition(
  unitPath: string,
  live: DevStandSystemdUnitSnapshot | undefined,
): Promise<boolean> {
  if (!live?.startedAt || live.mainPid === null) return false;
  const file = await lstatOrNull(unitPath);
  if (file === null) return false;
  return Math.floor(Date.parse(live.startedAt) / 1000) < Math.floor(file.mtimeMs / 1000);
}
