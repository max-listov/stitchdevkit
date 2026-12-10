import {
  STANDBY_BINDING_SUFFIX,
  STANDBY_UNIT_SUFFIX,
} from '../contract/reserved-names.ts';

/**
 * The names of a role's standby unit: the second instance of the role a release starts on its
 * standby port behind the node's traffic switch, beside the canonical unit that keeps serving.
 *
 * Derived, never declared, so a role has one standby and its name says whose it is. A declared unit
 * or process name with the suffix is refused (`isReservedStandbyName`), so a standby never takes the
 * name of another role.
 */
export function standbySystemdUnit(unit: string): string {
  if (!unit.endsWith('.service'))
    throw new Error(`a standby unit is derived from a service unit: ${unit}`);
  return `${unit.slice(0, -'.service'.length)}${STANDBY_UNIT_SUFFIX}`;
}

/**
 * The name the standby unit's binding environment is written under: its own file, because the
 * canonical unit keeps reading the previous release's binding while the candidate runs.
 */
export function standbyBindingName(processName: string): string {
  return `${processName}${STANDBY_BINDING_SUFFIX}`;
}
