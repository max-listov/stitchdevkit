import { z } from 'zod';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { StaticServingSchema } from '../contract/static-site-contract.ts';
import {
  type AppPart,
  AppPartSchema,
  assertPartServingFields,
} from './app-capabilities.ts';
import type {
  AppEnvironmentOverride,
  AppPartEnvOverride,
  AppRoleEnvOverride,
} from './app-environment-schemas.ts';
import { type AppRole, AppRoleSchema, isHttpRole, isStaticSite } from './app-schemas.ts';
import type { AppDeclaration } from './define-app.ts';

function assertUniqueProbeIds(probes: readonly ReleaseProbe[], owner: string): void {
  const seen = new Set<string>();
  for (const probe of probes) {
    if (seen.has(probe.id)) {
      throw new ReleaseRefusal(
        'app-probe-duplicate-id',
        `${owner} declares probe ${probe.id} more than once`,
      );
    }
    seen.add(probe.id);
  }
}

/**
 * Merges base and environment-override probes by `id`: matching IDs replace in place while new
 * IDs append, and duplicates within a single list are refused fail-closed.
 */
function mergeProbesById(
  base: readonly ReleaseProbe[] | undefined,
  override: readonly ReleaseProbe[] | undefined,
  owner: string,
): ReleaseProbe[] | undefined {
  if (base !== undefined) assertUniqueProbeIds(base, owner);
  if (override !== undefined) assertUniqueProbeIds(override, owner);
  if (base === undefined && override === undefined) return undefined;
  const merged = [...(base ?? [])];
  for (const probe of override ?? []) {
    const existingIndex = merged.findIndex((candidate) => candidate.id === probe.id);
    if (existingIndex >= 0) merged[existingIndex] = probe;
    else merged.push(probe);
  }
  return merged;
}

function mergeRoleOverride(
  roleId: string,
  base: AppRole,
  override: AppRoleEnvOverride,
  environment: string,
): AppRole {
  /* A site has neither; an override that names one is refused by the schema of the role below. */
  const { env: baseEnv, probes: baseProbes } = isStaticSite(base)
    ? { env: undefined, probes: undefined }
    : base;
  const mergedEnv =
    baseEnv !== undefined || override.env !== undefined
      ? { ...(baseEnv ?? {}), ...(override.env ?? {}) }
      : undefined;
  const mergedProbes = mergeProbesById(
    baseProbes,
    override.probes,
    `role ${roleId} (${environment})`,
  );
  const { env: _env, probes: _probes, readiness: overrideReadiness, ...rest } = override;
  let mergedReadiness: unknown = overrideReadiness;
  if (
    base.preset === 'telegramBot' &&
    typeof overrideReadiness === 'object' &&
    overrideReadiness !== null &&
    base.readiness !== undefined
  ) {
    mergedReadiness = {
      ...base.readiness,
      ...overrideReadiness,
      ...(overrideReadiness.timeoutMs === undefined
        ? { timeoutMs: base.readiness.timeoutMs }
        : {}),
    };
  }
  const candidate: Record<string, unknown> = {
    ...base,
    ...rest,
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
    ...(mergedProbes !== undefined ? { probes: mergedProbes } : {}),
    ...(overrideReadiness !== undefined ? { readiness: mergedReadiness } : {}),
  };
  if (base.preset === 'telegramBot') {
    if (override.apiRoot !== undefined && override.apiRootEnv === undefined) {
      delete candidate.apiRootEnv;
    } else if (override.apiRootEnv !== undefined && override.apiRoot === undefined) {
      delete candidate.apiRoot;
    }
  }
  return AppRoleSchema.parse(candidate);
}

function mergePartOverride(
  partId: string,
  base: AppPart | undefined,
  override: AppPartEnvOverride,
  environment: string,
): AppPart {
  if (base === undefined && override.dir === undefined) {
    throw new ReleaseRefusal(
      'app-environment-part-unknown',
      `environments.${environment}.parts.${partId} overrides no base part and declares no dir`,
    );
  }
  const mergedServing =
    override.serving !== undefined
      ? StaticServingSchema.parse({
          ...(base?.serving ?? {}),
          ...override.serving,
        })
      : base?.serving;
  const { serving: _serving, ...rest } = override;
  return AppPartSchema.parse({
    ...(base ?? {}),
    ...rest,
    ...(mergedServing !== undefined ? { serving: mergedServing } : {}),
  });
}

function mergeAppEnv(
  base: AppDeclaration['env'],
  override: AppEnvironmentOverride['env'],
): AppDeclaration['env'] {
  if (base === undefined && override === undefined) return undefined;
  return {
    secret: [...new Set([...(base?.secret ?? []), ...(override?.secret ?? [])])],
    plain: { ...(base?.plain ?? {}), ...(override?.plain ?? {}) },
  };
}

/** Validates invariants that apply once an app's environment overrides have been merged. */
function validateMergedAppConstraints(
  app: AppDeclaration,
  environmentLabel?: string,
): void {
  const scope = environmentLabel ? ` (${environmentLabel})` : '';
  if (
    app.availabilityMeasurement !== undefined &&
    app.availabilityMeasurementNotApplicable !== undefined
  ) {
    throw new ReleaseRefusal(
      'app-availability-conflict',
      `application ${app.id}${scope} cannot declare both availabilityMeasurement and availabilityMeasurementNotApplicable`,
    );
  }
  if (app.probes !== undefined) {
    assertUniqueProbeIds(app.probes, `application ${app.id}${scope}`);
  }
  for (const [roleId, role] of Object.entries(app.roles)) {
    if (!isStaticSite(role) && role.probes !== undefined) {
      assertUniqueProbeIds(role.probes, `role ${roleId}${scope}`);
    }
    if (isHttpRole(role) || isStaticSite(role)) {
      if (role.routes === false && role.tls !== undefined) {
        throw new ReleaseRefusal(
          'app-routes-disabled-conflict',
          `role ${roleId}${scope} sets routes: false and cannot declare tls`,
        );
      }
      if (
        app.routing === 'external' &&
        (Array.isArray(role.routes) || role.tls !== undefined)
      ) {
        throw new ReleaseRefusal(
          'app-routes-disabled-conflict',
          `application ${app.id}${scope} sets routing: 'external', so role ${roleId} cannot declare managed routes or tls`,
        );
      }
    }
  }
  for (const [partId, part] of Object.entries(app.parts ?? {})) {
    assertPartServingFields(partId, part, scope);
    if (part.routes === false && part.tls !== undefined) {
      throw new ReleaseRefusal(
        'app-routes-disabled-conflict',
        `part ${partId}${scope} sets routes: false and cannot declare tls`,
      );
    }
    if (
      app.routing === 'external' &&
      (Array.isArray(part.routes) || part.tls !== undefined)
    ) {
      throw new ReleaseRefusal(
        'app-routes-disabled-conflict',
        `application ${app.id}${scope} sets routing: 'external', so part ${partId} cannot declare managed routes or tls`,
      );
    }
  }
}

/** Merges one declared environment override onto the base `AppDeclaration`. */
function mergeAppWithEnvironment(
  base: AppDeclaration,
  environment: string,
  override: AppEnvironmentOverride,
): AppDeclaration {
  const mergedRoles: Record<string, AppRole> = { ...base.roles };
  for (const [roleId, roleOverride] of Object.entries(override.roles ?? {})) {
    const existing = mergedRoles[roleId];
    if (existing === undefined) {
      throw new ReleaseRefusal(
        'app-environment-role-unknown',
        `environments.${environment}.roles.${roleId} references undeclared role ${roleId}`,
      );
    }
    mergedRoles[roleId] = mergeRoleOverride(roleId, existing, roleOverride, environment);
  }
  const mergedParts: Record<string, AppPart> | undefined =
    base.parts !== undefined || override.parts !== undefined
      ? { ...(base.parts ?? {}) }
      : undefined;
  if (mergedParts !== undefined) {
    for (const [partId, partOverride] of Object.entries(override.parts ?? {})) {
      mergedParts[partId] = mergePartOverride(
        partId,
        mergedParts[partId],
        partOverride,
        environment,
      );
    }
  }
  const mergedProbes = mergeProbesById(
    base.probes,
    override.probes,
    `application ${base.id} (${environment})`,
  );
  const mergedEnv = mergeAppEnv(base.env, override.env);
  const availabilityMeasurement =
    override.availabilityMeasurement !== undefined
      ? override.availabilityMeasurement
      : override.availabilityMeasurementNotApplicable !== undefined
        ? undefined
        : base.availabilityMeasurement;
  const availabilityMeasurementNotApplicable =
    override.availabilityMeasurementNotApplicable !== undefined
      ? override.availabilityMeasurementNotApplicable
      : override.availabilityMeasurement !== undefined
        ? undefined
        : base.availabilityMeasurementNotApplicable;
  const {
    availabilityMeasurement: _baseAvail,
    availabilityMeasurementNotApplicable: _baseAvailNa,
    ...baseWithoutAvailability
  } = base;
  const merged: AppDeclaration = {
    ...baseWithoutAvailability,
    branch: override.branch ?? base.branch,
    roles: mergedRoles,
    ...(mergedParts !== undefined ? { parts: mergedParts } : {}),
    ...(mergedProbes !== undefined ? { probes: mergedProbes } : {}),
    ...(override.universalProbes !== undefined
      ? { universalProbes: override.universalProbes }
      : {}),
    ...(availabilityMeasurement !== undefined ? { availabilityMeasurement } : {}),
    ...(availabilityMeasurementNotApplicable !== undefined
      ? { availabilityMeasurementNotApplicable }
      : {}),
    ...(override.epochs !== undefined ? { epochs: override.epochs } : {}),
    ...(override.retention !== undefined ? { retention: override.retention } : {}),
    ...(override.retainedReleases !== undefined
      ? { retainedReleases: override.retainedReleases }
      : {}),
    ...(override.processActivation !== undefined
      ? { processActivation: override.processActivation }
      : {}),
    ...(override.onFailedVerification !== undefined
      ? { onFailedVerification: override.onFailedVerification }
      : {}),
    ...(override.readiness !== undefined ? { readiness: override.readiness } : {}),
    ...(override.routing !== undefined ? { routing: override.routing } : {}),
    ...(override.releaseTarget !== undefined
      ? { releaseTarget: override.releaseTarget }
      : {}),
    ...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
    ...(override.state !== undefined ? { state: override.state } : {}),
    ...(override.releaseTransition !== undefined
      ? { releaseTransition: override.releaseTransition }
      : {}),
    ...(override.errors !== undefined ? { errors: override.errors } : {}),
    ...(override.migrate !== undefined ? { migrate: override.migrate } : {}),
  };
  validateMergedAppConstraints(merged, environment);
  return merged;
}

/**
 * Resolves the effective `AppDeclaration`, target environment, and allowed `productRelease.unit.targets`
 * for an `expandApp` invocation. When `environments` is declared, unknown environments fail closed
 * with `app-environment-undeclared`.
 */
export function resolveAppForEnvironment(
  declaredApp: AppDeclaration,
  requestedEnvironment?: string,
): {
  readonly app: AppDeclaration;
  readonly environment: string;
  readonly targets: readonly string[];
} {
  const environments = declaredApp.environments;
  if (environments === undefined) {
    const environment = requestedEnvironment ?? 'production';
    validateMergedAppConstraints(declaredApp);
    return {
      app: declaredApp,
      environment,
      targets: [declaredApp.releaseTarget ?? environment],
    };
  }
  const declaredNames = Object.keys(environments);
  let environment: string;
  if (requestedEnvironment !== undefined) {
    if (!Object.hasOwn(environments, requestedEnvironment)) {
      throw new ReleaseRefusal(
        'app-environment-undeclared',
        `application ${declaredApp.id} declares environments ${declaredNames.join(', ')}, not ${requestedEnvironment}`,
      );
    }
    environment = requestedEnvironment;
  } else if (Object.hasOwn(environments, 'production')) {
    environment = 'production';
  } else if (declaredNames.length === 1 && declaredNames[0] !== undefined) {
    environment = declaredNames[0];
  } else {
    throw new ReleaseRefusal(
      'app-environment-required',
      `application ${declaredApp.id} declares environments ${declaredNames.join(', ')} without production; pass -e <env>`,
    );
  }
  const override = environments[environment];
  if (override === undefined) {
    throw new ReleaseRefusal(
      'app-environment-undeclared',
      `application ${declaredApp.id} declares environments ${declaredNames.join(', ')}, not ${environment}`,
    );
  }
  const targets = [
    ...new Set(
      Object.entries(environments).map(
        ([name, entry]) => entry.releaseTarget ?? declaredApp.releaseTarget ?? name,
      ),
    ),
  ];
  return {
    app: mergeAppWithEnvironment(declaredApp, environment, override),
    environment,
    targets,
  };
}

/** Eagerly validates base constraints and every declared environment override during `AppDeclarationSchema` parsing. */
export function validateDeclaredAppEnvironments(
  app: AppDeclaration,
  ctx: z.RefinementCtx,
): void {
  if (
    app.availabilityMeasurement !== undefined &&
    app.availabilityMeasurementNotApplicable !== undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['availabilityMeasurementNotApplicable'],
      message: `application ${app.id} cannot declare both availabilityMeasurement and availabilityMeasurementNotApplicable`,
    });
  }
  if (app.environments === undefined) {
    try {
      validateMergedAppConstraints(app);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  for (const [envName, override] of Object.entries(app.environments)) {
    try {
      mergeAppWithEnvironment(app, envName, override);
    } catch (error) {
      if (error instanceof z.ZodError) {
        for (const issue of error.issues) {
          ctx.addIssue({
            code: 'custom',
            path: ['environments', envName, ...issue.path],
            message: issue.message,
          });
        }
      } else {
        ctx.addIssue({
          code: 'custom',
          path: ['environments', envName],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
