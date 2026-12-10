import { parseQuickRunOwnership } from '../quick-run/ownership.ts';
import type { DiscoveredDevStandUnit } from './dev-stand-discovery.ts';

/**
 * Project a systemd unit file carrying `[X-StitchDevKit-QuickRun]` into the shared node
 * discovery contract so `apps list`, `apps status`, `apps top`, and read-only snapshots observe
 * declaration-free processes beside managed applications and DEV stands.
 */
export function discoverQuickRunUnitFromBytes(
  unit: string,
  bytes: Uint8Array,
): DiscoveredDevStandUnit | null {
  const ownership = parseQuickRunOwnership(bytes);
  if (ownership === null) return null;
  if (`${ownership.name}.service` !== unit) return null;
  return {
    unit,
    validUnit: true,
    standId: ownership.name,
    declaredProjectId: ownership.name,
    projectRoot: ownership.cwd,
    roleId: 'process',
    timer: null,
    environment: 'quick-run',
  };
}
