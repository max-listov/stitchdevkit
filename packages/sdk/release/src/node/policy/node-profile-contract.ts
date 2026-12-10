import { z } from 'zod';
import { AbsolutePathSchema } from '../../../../src/absolute-path.ts';
import { DeploymentReaderSchema } from '../../contract/deployment-readers.ts';
import { RuntimeResourceBudgetSchema } from '../../contract/runtime-manifest.ts';
import { PortRangeSchema } from '../../deployment/reservation-contract.ts';

/** The node's own layout for the applications it runs, beside `apps-profile.json`. */
export const NODE_PROFILE_FILE = 'node-profile.json';

const CanonicalRootSchema = AbsolutePathSchema.refine(
  (value) =>
    value !== '/' &&
    !value.endsWith('/') &&
    value
      .slice(1)
      .split('/')
      .every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
  { error: 'must be a canonical absolute directory other than "/"' },
);

const AccountNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/);

/**
 * `node-profile/v1`: what a node says about where the applications it runs live.
 *
 * Only facts no other node file holds. The node's identity and environment are
 * `apps-profile.json` (`nodeId`, `environment`), its Bun is `dev-stand-defaults.json`
 * (`bunPath`), the budget of heavy runs is `run-envelope.json`; none is repeated here.
 *
 * - `appsRoot`: the base under which the node issues a deployment's runtime root.
 * - `envRoot`: the base under which a deployment's environment file lives,
 *   `<envRoot>/<id>/<env>.env`.
 * - `service`: the account an application's service runs as, or `dynamic` for one the
 *   supervisor allocates per unit.
 * - `defaults`: the resource budget an application that declares none is given.
 * - `ports`: the range the node issues a role's port from; absent means the range its
 *   reservation registry already holds (41000–41999 on a node that wrote none).
 * - `webServer`: the account (or group) the node's web server runs as, `{ "user": "www-data" }` on
 *   Debian. A deployment whose files the web server serves from its release tree is given it as a
 *   reader; a node that serves no deployment's files names none.
 */
export const NodeProfileSchema = z.strictObject({
  schema: z.literal('node-profile/v1'),
  appsRoot: CanonicalRootSchema,
  envRoot: CanonicalRootSchema,
  service: z
    .union([
      z.literal('dynamic'),
      z.strictObject({ user: AccountNameSchema, group: AccountNameSchema }),
    ])
    .optional(),
  defaults: RuntimeResourceBudgetSchema.optional(),
  ports: PortRangeSchema.optional(),
  webServer: DeploymentReaderSchema.optional(),
});
export type NodeProfile = z.infer<typeof NodeProfileSchema>;

/** One line `node-policy` says about a sound node profile. */
export function describeNodeProfile(profile: NodeProfile): string {
  const service =
    profile.service === undefined
      ? 'no service account'
      : profile.service === 'dynamic'
        ? 'dynamic service account'
        : `service ${profile.service.user}:${profile.service.group}`;
  const defaults = profile.defaults
    ? `, default budget ${profile.defaults.memoryMb} MiB / ${profile.defaults.cpuPercent}%`
    : '';
  const ports = profile.ports ? `, ports ${profile.ports.from}–${profile.ports.to}` : '';
  const webServer = profile.webServer
    ? `, web server ${'user' in profile.webServer ? profile.webServer.user : `group ${profile.webServer.group}`}`
    : '';
  return `applications under ${profile.appsRoot}, environment files under ${profile.envRoot}, ${service}${defaults}${ports}${webServer}`;
}
