import type { ReleaseMemory } from '../policy/release-memory-contract.ts';
import { StandStateUnreadableError } from './stand-state-unreadable.ts';
import { type SystemdStandControl, systemSystemd } from './systemd-stand-control.ts';

/** Online systemd stands this node does not allow pausing (kept or unlisted in `systemdSlice`). */
export async function onlineNonPausableStands(
  memory: ReleaseMemory | null,
  systemd: SystemdStandControl = systemSystemd,
): Promise<string[]> {
  if (memory === null) return [];
  const pausableSystemd = new Set(memory.pauseSystemd.map((entry) => entry.unit));
  const candidateSet = new Set((memory.keepSystemd ?? []).map((entry) => entry.unit));
  if (memory.systemdSlice !== undefined) {
    const sliceUnits = await systemd.sliceServices(memory.systemdSlice);
    if (sliceUnits === null)
      throw new StandStateUnreadableError({
        supervisor: 'systemd',
        stands: [memory.systemdSlice],
        reason: 'the services of the slice could not be read',
      });
    for (const unit of sliceUnits) {
      if (!pausableSystemd.has(unit)) candidateSet.add(unit);
    }
  }
  const candidates = [...candidateSet];
  return candidates.length > 0 ? await systemd.online(candidates) : [];
}
