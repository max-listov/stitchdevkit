import { z } from 'zod';
import type { ReleaseAvailabilityPolicy } from '../../../src/release-availability.ts';
import type { DeploymentRouteLoggingPolicy } from '../contract/route-logging.ts';
import type { DeploymentRouteRoleSchema } from '../contract/routing.ts';
import {
  type HttpAvailabilityTarget,
  httpAvailabilityMeasurement,
} from '../release/availability-http.ts';
import { filterCanonicalPlacements } from '../release/passport-read.ts';
import { type AppDeclaration, appHealthSpec } from './define-app.ts';

const DEFAULT_ROUTE_LOGGING: DeploymentRouteLoggingPolicy = {
  owner: 'node-owned',
  ordinary: { errorLevel: 'warn' },
  security: 'node-owned',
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

/**
 * Derives managed routes (forwarding role-level `tls`) and public HTTP availability targets from
 * `.passport.json` placements for the selected environment.
 */
export function deriveRoutesAndAvailability(input: {
  app: AppDeclaration;
  environment: string;
  placements: readonly { domain: string; environment: string; target: string }[];
  routesNotApplicable: string | undefined;
}): {
  routes: z.input<typeof DeploymentRouteRoleSchema>[];
  availabilityTargets: HttpAvailabilityTarget[];
  availabilityMeasurement: ReleaseAvailabilityPolicy | undefined;
  availabilityMeasurementNotApplicable: string | undefined;
} {
  const envPlacements = input.placements.filter(
    (placement) => placement.environment === input.environment,
  );
  const routes: z.input<typeof DeploymentRouteRoleSchema>[] = [];
  const availabilityTargets: HttpAvailabilityTarget[] = [];
  let hasHttpRole = false;

  for (const [roleId, role] of Object.entries(input.app.roles)) {
    if (role.preset !== 'bunApi' && role.preset !== 'nextApp') continue;
    hasHttpRole = true;
    const rolePlacements = envPlacements.filter(
      (placement) => placement.target === roleId,
    );
    if (rolePlacements.length === 0) continue;
    routes.push({
      id: roleId,
      targetId: roleId,
      logging: DEFAULT_ROUTE_LOGGING,
      ...(role.tls !== undefined ? { tls: role.tls } : {}),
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

  const primaryRoutedRoleId = routes[0]?.targetId;
  if (availabilityTargets.length > 0 && primaryRoutedRoleId !== undefined) {
    return {
      routes,
      availabilityTargets,
      availabilityMeasurement: httpAvailabilityMeasurement({
        ...DEFAULT_AVAILABILITY_WINDOWS,
        probeId: `${primaryRoutedRoleId}-readiness`,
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
      hasHttpRole && input.routesNotApplicable !== undefined
        ? input.routesNotApplicable
        : undefined,
  };
}
