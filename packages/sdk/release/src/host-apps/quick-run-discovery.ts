import { DEFAULT_QUICK_RUN_ENVIRONMENT } from '../quick-run/contract.ts';
import { parseQuickRunOwnership } from '../quick-run/ownership.ts';
import { adHocRoleId, type DiscoveredDevStandUnit } from './discovered-unit.ts';

/**
 * Project a systemd unit file carrying `[X-StitchDevKit-QuickRun]` into the shared node
 * discovery contract so `apps list`, `apps status`, `apps top`, and read-only snapshots observe
 * declaration-free ad-hoc processes beside managed applications and DEV stands.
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
    declaredProjectId: ownership.project ?? null,
    projectRoot: ownership.cwd,
    roleId: adHocRoleId(ownership.name),
    timer: null,
    management: 'ad-hoc',
    environment: ownership.environment ?? DEFAULT_QUICK_RUN_ENVIRONMENT,
  };
}
