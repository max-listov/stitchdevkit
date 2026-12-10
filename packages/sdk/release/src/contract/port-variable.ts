import { z } from 'zod';
import { isReservedInfrastructureName } from './reserved-names.ts';

/**
 * A port reservation key owned by a deployment:
 * - bare `VARIABLE` (e.g. `WEB_PORT`, `PORT`) when only one role in the deployment reads that name;
 * - scoped `<targetId>:VARIABLE` (e.g. `backend:PORT`, `frontend:PORT`) when multiple roles in the
 *   same deployment read the same environment variable name and each needs its own port.
 */
export const PortVariableKeySchema = z
  .string()
  .regex(/^(?:[a-z0-9-]+:)?[A-Z][A-Z0-9_]*$/);

/** Whether a port reservation key is scoped to a specific target (`<targetId>:VARIABLE`). */
export function isScopedPortVariableKey(key: string): boolean {
  return key.includes(':');
}

/** Build the scoped reservation key for a role/target sharing a port variable name. */
export function scopedPortVariableKey(targetId: string, variable: string): string {
  return `${targetId}:${variable}`;
}

/** Extract the bare environment variable name carried to a process from a reservation key. */
export function barePortEnvironmentName(key: string): string {
  const separator = key.indexOf(':');
  return separator === -1 ? key : key.slice(separator + 1);
}

/**
 * Declared port names whose target scope is a name DevKit keeps for itself
 * (`isReservedInfrastructureName`): the node files its own reservations under it, the standby
 * ports of the traffic switch among them, so a project's port there would read as the node's.
 */
export function reservedPortVariableKeys(keys: readonly string[]): string[] {
  return keys.filter(
    (key) =>
      isScopedPortVariableKey(key) &&
      isReservedInfrastructureName(key.slice(0, key.indexOf(':'))),
  );
}

/** Bare variable names that appear both unscoped (`PORT`) and scoped (`role:PORT`) in one list. */
export function mixedScopedAndBarePortVariables(keys: readonly string[]): string[] {
  const bare = new Set<string>();
  const scoped = new Set<string>();
  for (const key of keys) {
    if (isScopedPortVariableKey(key)) scoped.add(barePortEnvironmentName(key));
    else bare.add(key);
  }
  return [...bare].filter((name) => scoped.has(name)).sort();
}
