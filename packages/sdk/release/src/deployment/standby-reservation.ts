import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  barePortEnvironmentName,
  isScopedPortVariableKey,
} from '../contract/port-variable.ts';
import { TRAFFIC_SWITCH_STANDBY_SCOPE } from '../contract/reserved-names.ts';
import type { DeploymentReservation } from './reservation-contract.ts';

/**
 * The standby port of a role behind the traffic switch is an ordinary `deployment-reservations/v1`
 * entry of the same deployment, under a key in the scope DevKit reserves for it.
 *
 * The registry is the node's, and DevKit versions read it side by side: a field added to the strict
 * v1 entry would fail every older reader's whole read. An entry of its own is read by every version
 * as a port the deployment holds, so none of them hands it out. The role it stands beside is derived
 * from the key, with nothing written anywhere else: `PORT` stands beside as `devkit-standby:PORT`,
 * `api:PORT` as `devkit-standby-api:PORT`. A project cannot declare a target or a port under
 * `devkit-standby` (`isReservedInfrastructureName`), so the key says one thing.
 *
 * A version before DevKit 0.310.0 that releases the same deployment does not declare the key and
 * releases it as a name the deployment stopped declaring: the port is quarantined for a day and then
 * free, and the next release through the switch reserves a standby port again.
 */
export function standbyReservationKey(variable: string): string {
  if (!isScopedPortVariableKey(variable))
    return `${TRAFFIC_SWITCH_STANDBY_SCOPE}:${variable}`;
  const scope = variable.slice(0, variable.indexOf(':'));
  return `${TRAFFIC_SWITCH_STANDBY_SCOPE}-${scope}:${barePortEnvironmentName(variable)}`;
}

/** The key of the role a standby reservation key stands beside, or null for any other key. */
export function standbyRoleKey(key: string): string | null {
  if (!isScopedPortVariableKey(key)) return null;
  const scope = key.slice(0, key.indexOf(':'));
  const name = barePortEnvironmentName(key);
  if (scope === TRAFFIC_SWITCH_STANDBY_SCOPE) return name;
  const prefix = `${TRAFFIC_SWITCH_STANDBY_SCOPE}-`;
  return scope.startsWith(prefix) ? `${scope.slice(prefix.length)}:${name}` : null;
}

/** Whether a reservation is a standby port rather than a port a role was declared under. */
export function isStandbyReservation(
  entry: Pick<DeploymentReservation, 'variable'>,
): boolean {
  return standbyRoleKey(entry.variable) !== null;
}

/** The standby reservation of a deployment's role, when the node gave it one. */
export function standbyReservationOf(
  reservations: readonly DeploymentReservation[],
  identity: ReleaseObservationIdentity,
  variable: string,
): DeploymentReservation | undefined {
  const key = canonicalJson(identity);
  const standby = standbyReservationKey(variable);
  return reservations.find(
    (entry) => entry.variable === standby && canonicalJson(entry.identity) === key,
  );
}
