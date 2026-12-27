import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  type InstalledNodeRoutes,
  routesThroughSwitch,
} from '../adapters/systemd-switch-routed.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { installedRouteSurface } from '../engine/stages/activation-route-surface.ts';
import { readHostAppsCatalog } from '../host-apps/catalog.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { routeWriterOf } from '../node/route/routes-read.ts';
import { readNodeDevBuildActive } from '../node/update/dev-build.ts';
import {
  type NodeTrafficSwitchAnswer,
  observeNodeTrafficSwitch,
} from '../traffic-switch/node-answer.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';
import {
  type EffectiveNginxReader,
  memoizedEffectiveNginx,
  type ProjectOwnedSwitchRoute,
} from '../traffic-switch/node-nginx-routes.ts';

export const DEPLOYMENT_TRAFFIC_READ_V1 = 'deployment-traffic-read/v1';
export const DEPLOYMENT_TRAFFIC_READ_V2 = 'deployment-traffic-read/v2';

const RouteWriterSchema = z.enum(['node', 'project']);
const SwitchAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('undeclared') }),
  z.strictObject({
    status: z.literal('answering'),
    listen: z.string().min(1),
    version: z.string().min(1),
    services: z.array(z.string()),
  }),
  z.strictObject({ status: z.literal('silent'), detail: z.string() }),
]);

const DeploymentTrafficReadV1Schema = z.strictObject({
  schema: z.literal(DEPLOYMENT_TRAFFIC_READ_V1),
  identity: ReleaseObservationIdentitySchema,
  switch: SwitchAnswerSchema,
  routesThroughSwitch: z.array(z.string()).nullable(),
});

const DeploymentTrafficReadV2Schema = z.strictObject({
  schema: z.literal(DEPLOYMENT_TRAFFIC_READ_V2),
  identity: ReleaseObservationIdentitySchema,
  switch: SwitchAnswerSchema,
  routesThroughSwitch: z.array(z.string()).nullable(),
  routeWriters: z.record(z.string().min(1), RouteWriterSchema),
  hasNodeRouteGrants: z.boolean(),
  /** Whether the node runs a working-tree dev build; `null` when `dev-build.json` is unreadable. */
  devBuild: z.boolean().nullable(),
});

/**
 * `deployment-traffic-read/v1` (default, kept byte-identical for prior-version callers) and
 * opt-in `deployment-traffic-read/v2` (adds `routeWriters` and `hasNodeRouteGrants` so
 * `explain --node` distinguishes node-managed routes from project-owned vhosts).
 */
export const DeploymentTrafficReadSchema = z.discriminatedUnion('schema', [
  DeploymentTrafficReadV1Schema,
  DeploymentTrafficReadV2Schema,
]);
export type DeploymentTrafficRead = z.infer<typeof DeploymentTrafficReadSchema>;
export type DeploymentTrafficReadSchemaName =
  typeof DEPLOYMENT_TRAFFIC_READ_V1 | typeof DEPLOYMENT_TRAFFIC_READ_V2;

/** What `explain --node` holds of the node's traffic: its answer, or why there is none. */
export type NodeTrafficAnswer =
  | { status: 'answered'; read: DeploymentTrafficRead }
  | { status: 'unavailable'; reason: 'node-unanswered'; detail: string };

/** The deployment's traffic as this node holds it: its switch, and the routes it sends through it. */
export async function readThisNodeDeploymentTraffic(input: {
  identity: ReleaseObservationIdentity;
  targetRoot?: string;
  schema?: DeploymentTrafficReadSchemaName;
  /** The node's switch; asked on its control socket unless named. */
  observe?: () => Promise<NodeTrafficSwitchAnswer>;
  /** The routes the node installed; its route registry unless named. */
  installed?: InstalledNodeRoutes;
  /** Declared routes to check when `catalog.json` is not read directly (for example in tests). */
  routes?: readonly ProjectOwnedSwitchRoute[];
  /** Effective nginx reader for ungranted project-owned routes; defaults to the node's driver when `installed` is not injected. */
  effectiveNginx?: EffectiveNginxReader;
}): Promise<DeploymentTrafficRead> {
  const schema = input.schema ?? DEPLOYMENT_TRAFFIC_READ_V1;
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  const paths = hostAppsPlatformPaths(root);
  const profileFile = paths.profileFile;
  const observed = await (
    input.observe ?? (() => observeNodeTrafficSwitch(trafficSwitchNodeLayout(root)))
  )();
  const devBuild =
    schema === DEPLOYMENT_TRAFFIC_READ_V2
      ? await readNodeDevBuildActive(paths)
      : undefined;
  let through: ReadonlySet<string> | null = null;
  const routeWriters: Record<string, 'node' | 'project'> = {};
  let hasNodeRouteGrants = false;
  if (observed.status === 'answering') {
    const surface = await installedRouteSurface(profileFile);
    const stateRoot = surface.stateRoot ?? hostAppsPlatformPaths(root).stateRoot;
    const installedList = input.installed
      ? await input.installed(profileFile)
      : (await readNodeRouteRegistry(stateRoot)).routes;
    const key = canonicalJson(input.identity);
    const declaredRoutes: readonly ProjectOwnedSwitchRoute[] =
      input.routes !== undefined
        ? input.routes
        : (
            (
              await readHostAppsCatalog(path.join(stateRoot, 'catalog.json'))
            ).deployments.find((entry) => canonicalJson(entry.identity) === key)
              ?.routes ?? []
          )
            .filter((route) => route.upstream !== undefined)
            .map((route) => ({
              id: route.id,
              domains: route.domains,
              pathPrefix: route.pathPrefix,
            }));
    const effectiveNginx =
      input.effectiveNginx ??
      (input.installed === undefined
        ? memoizedEffectiveNginx(() => surface.driver.effectiveConfig())
        : undefined);
    through = await routesThroughSwitch({
      identity: input.identity,
      listen: observed.listen,
      installed: async () => installedList,
      nodeProfileFile: profileFile,
      routes: declaredRoutes,
      includeRoot: surface.ownership.includeRoot,
      ...(surface.ownership.domainPolicies
        ? { domainPolicies: surface.ownership.domainPolicies }
        : {}),
      ...(effectiveNginx ? { effectiveNginx } : {}),
    });
    if (schema === DEPLOYMENT_TRAFFIC_READ_V2) {
      hasNodeRouteGrants =
        surface.ownership.includeRoot !== null &&
        (surface.ownership.domainPolicies?.some(
          (policy) => canonicalJson(policy.identity) === key,
        ) ??
          false);
      for (const fragment of installedList) {
        if (canonicalJson(fragment.identity) === key) {
          routeWriters[fragment.routeId] = 'node';
        }
      }
      for (const route of declaredRoutes) {
        if (Object.hasOwn(routeWriters, route.id)) continue;
        routeWriters[route.id] = routeWriterOf({
          identity: input.identity,
          domains: route.domains,
          includeRoot: surface.ownership.includeRoot,
          ...(surface.ownership.domainPolicies
            ? { domainPolicies: surface.ownership.domainPolicies }
            : {}),
        });
      }
    }
  }
  const base = {
    identity: input.identity,
    switch: observed,
    routesThroughSwitch: through === null ? null : [...through].sort(),
  };
  return DeploymentTrafficReadSchema.parse(
    schema === DEPLOYMENT_TRAFFIC_READ_V2
      ? {
          schema,
          ...base,
          routeWriters,
          hasNodeRouteGrants,
          devBuild: devBuild ?? null,
        }
      : { schema: DEPLOYMENT_TRAFFIC_READ_V1, ...base },
  );
}
