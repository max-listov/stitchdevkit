import { liveAppTree } from '../app/app-tree.ts';
import { readOptionalAppPassportPlacements } from '../app/app-workspace.ts';
import type { RoleAddress } from '../app/role-addresses.ts';
import { filterCanonicalPlacements } from '../release/passport-read.ts';

/**
 * Where every listening role of a stand is reached. A browser takes the name the passport gives the
 * role in this environment, and the port of the machine where it gives none.
 */
export async function appStandAddresses(input: {
  projectRoot: string;
  environment: string;
  ports: Readonly<Record<string, number>>;
}): Promise<Record<string, RoleAddress>> {
  const { placements } = await readOptionalAppPassportPlacements(
    liveAppTree(input.projectRoot),
  );
  const named = filterCanonicalPlacements(
    placements.filter(({ environment }) => environment === input.environment),
  );
  return Object.fromEntries(
    Object.entries(input.ports).map(([roleId, port]) => {
      const local = `http://127.0.0.1:${port}`;
      const domains = named.filter(({ target }) => target === roleId);
      const domain = domains.length === 1 ? domains[0]?.domain : undefined;
      return [
        roleId,
        { local, public: domain === undefined ? local : `https://${domain}` },
      ];
    }),
  );
}
