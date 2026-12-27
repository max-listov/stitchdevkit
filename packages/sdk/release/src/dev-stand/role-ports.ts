import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
} from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import { portsDevStand } from './overview.ts';
import { readinessPort } from './role-listening-ports.ts';

/**
 * Refuse to start roles whose port another program holds, before anything is stopped or started. A
 * port a role of the stand holds is the stand's own: the role runs already, or hands its port on.
 */
export async function assertRolePortsAreFree(input: {
  declaration: DevStandDeclaration;
  roles: readonly DevStandRole[];
  driver: DevStandHostDriver;
}): Promise<void> {
  const { declaration, driver } = input;
  const taken: Array<{ role: string; port: number }> = [];
  for (const role of input.roles) {
    const port = readinessPort(role);
    if (port !== null && (await driver.probePort(port)) === 'occupied')
      taken.push({ role: role.id, port });
  }
  if (taken.length === 0) return;
  const { roles } = await portsDevStand({
    declaration,
    roles: declaration.roles.map((role) => role.id),
    driver,
  });
  /* A role whose ports the machine does not show may be the one that holds the port already. */
  if (roles.some(({ ports }) => ports === null)) return;
  const own = new Set(roles.flatMap(({ ports }) => ports ?? []));
  const foreign = taken.filter(({ port }) => !own.has(port));
  if (foreign.length === 0) return;
  const who =
    driver.platform === 'darwin'
      ? (port: number) => `lsof -nP -iTCP:${port} -sTCP:LISTEN`
      : (port: number) => `ss -ltnp 'sport = :${port}'`;
  throw new DevStandRunnerRefusal(
    'dev-stand-port-taken',
    `${foreign
      .map(
        ({ role, port }) =>
          `port ${port} of role "${role}" is held by another program (see it with: ${who(port)})`,
      )
      .join('; ')}. Stop it, or give the role another port`,
  );
}
