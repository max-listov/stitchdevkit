import type { DevStandRole } from './contract.ts';
import type { DevStandHostDriver, DevStandSystemdUnitSnapshot } from './host-driver.ts';

/**
 * The TCP ports the processes of a role listen on now: its cgroup on Linux, its process tree on
 * macOS. `null` when the machine does not show them.
 */
export async function roleListeningPorts(
  snapshot: DevStandSystemdUnitSnapshot | undefined,
  driver: DevStandHostDriver,
): Promise<number[] | null> {
  if (driver.platform === 'darwin') {
    const pid = snapshot?.mainPid ?? null;
    return pid === null ? [] : await driver.listeningPortsForPid(pid);
  }
  const group = snapshot?.controlGroup;
  return group === undefined ? [] : await driver.listeningPorts(group);
}

/** The port a role is asked for its readiness on; `null` when it declares no check. */
export function readinessPort(role: DevStandRole): number | null {
  if (role.readiness === undefined) return null;
  return Number(new URL(role.readiness.url).port || 80);
}

/**
 * Whether another program listens on the port the readiness of the role is asked on. An answer
 * alone does not say who gave it: a program that took the port first answers just as well. Where
 * the machine does not show whose the port is, nobody is accused: the answer is taken as the role's.
 */
export async function strangerHoldsReadinessPort(
  role: DevStandRole,
  snapshot: DevStandSystemdUnitSnapshot | undefined,
  driver: DevStandHostDriver,
): Promise<boolean> {
  const port = readinessPort(role);
  if (port === null) return false;
  const own = await roleListeningPorts(snapshot, driver);
  return own !== null && !own.includes(port);
}
