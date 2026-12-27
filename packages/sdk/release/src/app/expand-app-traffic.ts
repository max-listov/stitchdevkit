import { z } from 'zod';
import type { ReleaseAvailabilityPolicy } from '../../../src/release-availability.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { DeploymentRouteLoggingPolicy } from '../contract/route-logging.ts';
import type {
  DeploymentRouteRoleSchema,
  RouteTlsDeclaration,
} from '../contract/routing.ts';
import { readinessProbeId } from '../managed-application/managed-application-derivation.ts';
import {
  type HttpAvailabilityTarget,
  httpAvailabilityMeasurement,
} from '../release/availability-http.ts';
import { filterCanonicalPlacements } from '../release/passport-read.ts';
import { appHealthSpec, isHttpRole } from './app-schemas.ts';
import type { LoweredApp } from './app-static-sites.ts';

/** What a route that says nothing of logs asks: the node's own where it keeps them. */
export const DEFAULT_ROUTE_LOGGING: DeploymentRouteLoggingPolicy = {
  owner: 'node-owned',
  ordinary: { errorLevel: 'warn' },
  security: 'node-owned',
  optional: true,
};

const DEFAULT_AVAILABILITY_WINDOWS = {
  sampleIntervalMs: 1_000,
  preWindowMs: 2_000,
  postWindowMs: 2_000,
  timeoutMs: 120_000,
  requestTimeoutMs: 700,
};

function readDottedField(payload: unknown, fieldPath: string): unknown {
  let current: unknown = payload;
  for (const segment of fieldPath.split('.')) {
    if (typeof current !== 'object' || current === null || !(segment in current)) {
      return undefined;
    }
    current = Reflect.get(current, segment);
  }
  return current;
}

function jsonMatcherSchema(
  expected: Readonly<Record<string, string | number | boolean | null>>,
): z.ZodType {
  return z.custom<unknown>((payload) =>
    Object.entries(expected).every(
      ([fieldPath, value]) => readDottedField(payload, fieldPath) === value,
    ),
  );
}

type DeclaredRouteOverride = {
  id: string;
  pathPrefix: string;
  logging?: DeploymentRouteLoggingPolicy | undefined;
  exposure?: z.input<typeof DeploymentRouteRoleSchema>['exposure'];
};

function appendTargetRoutes(input: {
  ownerLabel: string;
  targetId: string;
  declaredRoutes: readonly DeclaredRouteOverride[] | false | undefined;
  tls: RouteTlsDeclaration | undefined;
  routesDisabled: boolean;
  routeIds: Set<string>;
  routes: z.input<typeof DeploymentRouteRoleSchema>[];
}): void {
  if (input.routesDisabled || input.declaredRoutes === false) return;
  const prefixes = new Set<string>();
  for (const route of input.declaredRoutes ?? [
    { id: input.targetId, pathPrefix: '/', exposure: null },
  ]) {
    if (input.routeIds.has(route.id))
      throw new ReleaseRefusal(
        'app-route-id-taken',
        `route ${route.id} is declared twice`,
      );
    if (prefixes.has(route.pathPrefix))
      throw new ReleaseRefusal(
        'app-route-prefix-taken',
        `${input.ownerLabel} declares route prefix ${route.pathPrefix} twice`,
      );
    input.routeIds.add(route.id);
    prefixes.add(route.pathPrefix);
    input.routes.push({
      ...route,
      targetId: input.targetId,
      logging: route.logging ?? DEFAULT_ROUTE_LOGGING,
      ...(input.tls !== undefined ? { tls: input.tls } : {}),
    });
  }
}

/**
 * Derives managed routes (forwarding role/part-level `tls` unless disabled via `routes: false`)
 * and public HTTP availability targets from `.passport.json` placements for the selected
 * environment across both listening roles and served static parts.
 */
export function deriveRoutesAndAvailability(input: {
  app: LoweredApp;
  environment: string;
  placements: readonly { domain: string; environment: string; target: string }[];
  routesNotApplicable: string | undefined;
}): {
  routes: z.input<typeof DeploymentRouteRoleSchema>[];
  availabilityTargets: HttpAvailabilityTarget[];
  availabilityMeasurement: ReleaseAvailabilityPolicy | undefined;
  availabilityMeasurementNotApplicable: string | undefined;
} {
  const routesDisabled = input.app.routing === 'external';
  const envPlacements = input.placements.filter(
    (placement) => placement.environment === input.environment,
  );
  const routes: z.input<typeof DeploymentRouteRoleSchema>[] = [];
  const availabilityTargets: HttpAvailabilityTarget[] = [];
  let hasHttpRole = false;
  let hasServedPart = false;
  let firstReadiness: string | undefined;
  const routeIds = new Set<string>();

  for (const [roleId, role] of Object.entries(input.app.roles)) {
    if (!isHttpRole(role)) continue;
    hasHttpRole = true;
    const rolePlacements = envPlacements.filter(
      (placement) => placement.target === roleId,
    );
    if (rolePlacements.length === 0) {
      if (
        Array.isArray(role.routes) &&
        !input.placements.some((site) => site.target === roleId)
      )
        throw new ReleaseRefusal(
          'app-route-target-unplaced',
          `role ${roleId} declares routes but no passport site targets it`,
        );
      continue;
    }
    appendTargetRoutes({
      ownerLabel: `role ${roleId}`,
      targetId: roleId,
      declaredRoutes: role.routes,
      tls: role.tls,
      routesDisabled,
      routeIds,
      routes,
    });
    firstReadiness ??= readinessProbeId({
      id: roleId,
      ...(role.readiness !== undefined ? { readinessProbeId: role.readiness } : {}),
    });
    const canonicalDomains = [
      ...new Set(
        filterCanonicalPlacements(rolePlacements).map((placement) => placement.domain),
      ),
    ].sort();
    const health = appHealthSpec(role.health);
    for (const domain of canonicalDomains) {
      availabilityTargets.push({
        id: canonicalDomains.length === 1 ? roleId : `${roleId}:${domain}`,
        url: `https://${domain}${health.path}`,
        ...(health.json !== undefined ? { body: jsonMatcherSchema(health.json) } : {}),
      });
    }
  }

  for (const [partId, part] of Object.entries(input.app.parts ?? {})) {
    if (part.serving === undefined) continue;
    hasServedPart = true;
    const targetId = part.targetId ?? partId;
    const partPlacements = envPlacements.filter(
      (placement) => placement.target === targetId,
    );
    if (partPlacements.length === 0) {
      if (
        Array.isArray(part.routes) &&
        !input.placements.some((site) => site.target === targetId)
      )
        throw new ReleaseRefusal(
          'app-route-target-unplaced',
          `part ${partId} declares routes but no passport site targets ${targetId}`,
        );
      continue;
    }
    appendTargetRoutes({
      ownerLabel: `part ${partId}`,
      targetId,
      declaredRoutes: part.routes,
      tls: part.tls,
      routesDisabled,
      routeIds,
      routes,
    });
    const canonicalDomains = [
      ...new Set(
        filterCanonicalPlacements(partPlacements).map((placement) => placement.domain),
      ),
    ].sort();
    for (const domain of canonicalDomains) {
      availabilityTargets.push({
        id: canonicalDomains.length === 1 ? targetId : `${targetId}:${domain}`,
        url: `https://${domain}/`,
      });
    }
  }

  if (input.app.availabilityMeasurement !== undefined) {
    return {
      routes,
      availabilityTargets,
      availabilityMeasurement: input.app.availabilityMeasurement,
      availabilityMeasurementNotApplicable: undefined,
    };
  }
  if (input.app.availabilityMeasurementNotApplicable !== undefined) {
    return {
      routes,
      availabilityTargets,
      availabilityMeasurement: undefined,
      availabilityMeasurementNotApplicable:
        input.app.availabilityMeasurementNotApplicable,
    };
  }
  const effectiveReadiness =
    firstReadiness ?? input.app.probes?.find((probe) => probe.phase === 'public')?.id;
  if (availabilityTargets.length > 0 && effectiveReadiness !== undefined) {
    return {
      routes,
      availabilityTargets,
      availabilityMeasurement: httpAvailabilityMeasurement({
        ...DEFAULT_AVAILABILITY_WINDOWS,
        probeId: effectiveReadiness,
        targets: availabilityTargets,
      }),
      availabilityMeasurementNotApplicable: undefined,
    };
  }
  return {
    routes,
    availabilityTargets,
    availabilityMeasurement: undefined,
    availabilityMeasurementNotApplicable:
      (hasHttpRole || hasServedPart) && input.routesNotApplicable !== undefined
        ? input.routesNotApplicable
        : undefined,
  };
}
