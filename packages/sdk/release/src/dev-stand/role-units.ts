import { systemdTimerOf } from '../contract/systemd-schedule.ts';
import { type DevStandRole, resolveDevStandRoleUnit } from './contract.ts';

/** The unit `enable` installs and `up` starts: a continuous role's service, a scheduled role's timer. */
export function devStandInstalledUnit(
  standId: string,
  role: Pick<DevStandRole, 'id' | 'unit' | 'schedule'>,
): string {
  const unit = resolveDevStandRoleUnit(standId, role);
  return role.schedule === undefined ? unit : systemdTimerOf(unit);
}

/** Every unit of a role, in stop order: a scheduled role's timer before its service. */
export function devStandRoleUnits(
  standId: string,
  role: Pick<DevStandRole, 'id' | 'unit' | 'schedule'>,
): string[] {
  const unit = resolveDevStandRoleUnit(standId, role);
  return role.schedule === undefined ? [unit] : [systemdTimerOf(unit), unit];
}
