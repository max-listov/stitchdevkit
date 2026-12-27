import type { RoleAddress } from '../app/role-addresses.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { placedTargetVariable } from '../deployment/placement.ts';
import {
  type DeclaredPlacement,
  filterCanonicalPlacements,
} from '../release/passport-read.ts';

/**
 * Puts the address of every listening role of the deployment onto `project.nodeRoleAddresses`: the
 * port the node issued it, and the name the passport places it on in this environment. A role with
 * no name of its own, or with several, has no address for a browser: nothing says which one is it.
 *
 * The port is the canonical one also while a release runs its standby copy beside it, so a role
 * never keeps the address of a copy that is about to stop.
 */
export function withReleaseRoleAddresses<Project extends ReleaseProject>(
  project: Project,
  input: {
    placements: readonly DeclaredPlacement[];
    issuedPorts: Readonly<Record<string, string>> | undefined;
  },
): Project {
  const environment = resolveReleaseObservationIdentity(project)?.environment;
  const placed = filterCanonicalPlacements(
    input.placements.filter((placement) => placement.environment === environment),
  );
  const addresses: Record<string, RoleAddress> = {};
  for (const { id } of project.runtimeManifest?.targets ?? []) {
    const variable = placedTargetVariable(project, id);
    const port = variable === undefined ? undefined : input.issuedPorts?.[variable];
    if (port === undefined) continue;
    const domains = new Set(
      placed.filter(({ target }) => target === id).map(({ domain }) => domain),
    );
    const [domain] = domains;
    addresses[id] = {
      local: `http://127.0.0.1:${port}`,
      ...(domains.size === 1 ? { public: `https://${domain}` } : {}),
    };
  }
  return Object.keys(addresses).length === 0
    ? project
    : { ...project, nodeRoleAddresses: addresses };
}
