import path from 'node:path';
import { z } from 'zod';
import type { ReleaseAvailabilityPolicy } from '../../../src/release-availability.ts';
import { createPrismaMigrationAdapter } from '../adapters/prisma-migrations.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import type { DeploymentRouteLoggingPolicy } from '../contract/route-logging.ts';
import type { DeploymentRouteRoleSchema } from '../contract/routing.ts';
import {
  type ApplicationRole,
  ApplicationRoleSchema,
} from '../managed-application/application-role.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../managed-application/managed-application-release.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../managed-application/role-presets.ts';
import {
  type HttpAvailabilityTarget,
  httpAvailabilityMeasurement,
} from '../release/availability-http.ts';
import {
  type AppPackageManifest,
  deriveShippingPaths,
  readAppManifest,
  readOptionalAppPassportPlacements,
  requireAppScript,
  resolveAppScriptLocation,
  transitiveWorkspaceInputs,
} from './app-workspace.ts';
import { type AppDeclaration, type AppRole, appHealthSpec } from './define-app.ts';

const DEFAULT_RUNTIME_ERRORS = [
  '\\bUnhandledPromiseRejection\\b',
  '\\bReferenceError\\b',
];

const DEFAULT_RESOURCE_BUDGET = { memoryMb: 512, cpuPercent: 100 };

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

function defaultOsIdentity(appId: string): string {
  return /^[0-9]/.test(appId) ? `app-${appId}` : appId;
}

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

function roleLogs(id: string) {
  return {
    out: `logs/${id}-out.log`,
    error: `logs/${id}-error.log`,
    combined: `logs/${id}.log`,
  };
}

/** The lower-level role a preset stands for, with the scripts its package actually holds. */
async function lowerRole(input: {
  app: AppDeclaration;
  id: string;
  role: AppRole;
  projectRoot: string;
  root: AppPackageManifest;
}): Promise<ApplicationRole> {
  const { app, id, role } = input;
  const own =
    role.dir === '.' ? input.root : await readAppManifest(input.projectRoot, role.dir);
  const why = `the release builds role ${id} with it`;
  const scripts = {
    build: requireAppScript(own, 'build', role.dir, why),
    ...(role.dir !== '.' && own.scripts?.check !== undefined ? { check: 'check' } : {}),
    ...(role.dir !== '.' && own.scripts?.test !== undefined ? { test: 'test' } : {}),
  };
  const workspaces =
    role.dir === '.'
      ? []
      : await transitiveWorkspaceInputs({
          projectRoot: input.projectRoot,
          root: input.root,
          roleDir: role.dir,
          roleManifest: own,
        });
  const dirInputs = role.dir === '.' ? ['src/**'] : [`${role.dir}/**`];
  const inputs = [
    ...new Set([
      ...dirInputs,
      ...workspaces,
      ...(role.inputs ?? []),
      'package.json',
      'bun.lock',
    ]),
  ];
  const plainEnv = app.env?.plain ?? {};
  const common = {
    id,
    dir: role.dir,
    inputs,
    scripts,
    logs: roleLogs(id),
    ...(Object.keys(plainEnv).length > 0 ? { environment: { ...plainEnv } } : {}),
    ...(role.entry !== undefined ? { entrypoint: role.entry } : {}),
    ...(role.args !== undefined ? { args: [...role.args] } : {}),
    ...(role.stopMs !== undefined ? { stopTimeoutMs: role.stopMs } : {}),
    ...(role.probes !== undefined ? { probes: [...role.probes] } : {}),
  };
  switch (role.preset) {
    case 'bunApi': {
      const health = appHealthSpec(role.health);
      return bunApiRole({
        ...common,
        healthPath: health.path,
        ...(health.json !== undefined ? { healthJson: health.json } : {}),
        ...(role.polls ? { exclusiveResource: `telegram-polling:${app.id}-${id}` } : {}),
      });
    }
    case 'nextApp': {
      const health = appHealthSpec(role.health);
      return nextAppRole({
        ...common,
        healthPath: health.path,
        ...(health.json !== undefined ? { healthJson: health.json } : {}),
        ...(role.standalone !== undefined ? { standalone: role.standalone } : {}),
        ...(role.launcherArgs !== undefined
          ? { launcherArgs: [...role.launcherArgs] }
          : {}),
      });
    }
    case 'telegramBot':
      return telegramBotRole({
        ...common,
        tokenEnv: role.token,
        exclusiveResource: `telegram-polling:${app.id}-${id}`,
        ...(role.apiRoot !== undefined ? { apiRoot: role.apiRoot } : {}),
        ...(role.apiRootEnv !== undefined ? { apiRootEnv: role.apiRootEnv } : {}),
      });
    case 'bunWorker':
      return ApplicationRoleSchema.parse({
        id,
        entrypoint: role.entry ?? path.posix.join(role.dir, 'dist/index.js'),
        packageRoot: role.dir,
        cwd: role.dir,
        inputs,
        outputs: [path.posix.join(role.dir, 'dist')],
        scripts,
        logs: roleLogs(id),
        ...(Object.keys(plainEnv).length > 0 ? { environment: { ...plainEnv } } : {}),
        ...(role.args !== undefined ? { args: [...role.args] } : {}),
        ...(role.stopMs !== undefined ? { stopTimeoutMs: role.stopMs } : {}),
        ...(role.probes !== undefined ? { probes: [...role.probes] } : {}),
        ...(role.polls
          ? { exclusive: { resource: `telegram-polling:${app.id}-${id}` } }
          : {}),
      });
  }
}

/**
 * Roles of one package are one component: the package has one build, so the application is
 * selected and built whole.
 */
function sharedPackageRoles(
  app: AppDeclaration,
  roles: readonly ApplicationRole[],
): {
  roles: ApplicationRole[];
  whole?: { inputs: string[]; outputs: string[] };
} {
  const entries = new Map<string, string>();
  for (const role of roles) {
    const clash = entries.get(role.entrypoint);
    if (clash !== undefined)
      throw new ReleaseRefusal(
        'app-roles-share-entry',
        `roles ${clash} and ${role.id} both run ${role.entrypoint}; two roles of one package are two programs: name each one's entry (for example entry: 'dist/${clash}.js' and entry: 'dist/${role.id}.js')`,
      );
    entries.set(role.entrypoint, role.id);
  }
  const dirs = Object.values(app.roles).map((role) => role.dir);
  if (new Set(dirs).size === dirs.length) return { roles: [...roles] };
  return {
    roles: roles.map(
      ({ inputs: _inputs, outputs: _outputs, scripts: _scripts, ...role }) => role,
    ),
    whole: {
      inputs: [...new Set(roles.flatMap((role) => role.inputs ?? []))],
      outputs: [...new Set(roles.flatMap((role) => role.outputs ?? []))],
    },
  };
}

function deriveRoutesAndAvailability(input: {
  app: AppDeclaration;
  environment: string;
  placements: readonly { domain: string; environment: string; target: string }[];
  routesNotApplicable: string | undefined;
}): {
  routes: z.input<typeof DeploymentRouteRoleSchema>[];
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
    const roleDomains = [
      ...new Set(
        envPlacements
          .filter((placement) => placement.target === roleId)
          .map((placement) => placement.domain),
      ),
    ].sort();
    if (roleDomains.length === 0) continue;
    routes.push({
      id: roleId,
      targetId: roleId,
      logging: DEFAULT_ROUTE_LOGGING,
    });
    const health = appHealthSpec(role.health);
    for (const domain of roleDomains) {
      availabilityTargets.push({
        id: roleDomains.length === 1 ? roleId : `${roleId}:${domain}`,
        url: `https://${domain}${health.path}`,
        ...(health.json !== undefined ? { body: jsonMatcherSchema(health.json) } : {}),
      });
    }
  }

  const primaryRoutedRoleId = routes[0]?.targetId;
  if (availabilityTargets.length > 0 && primaryRoutedRoleId !== undefined) {
    return {
      routes,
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
    availabilityMeasurement: undefined,
    availabilityMeasurementNotApplicable:
      hasHttpRole && input.routesNotApplicable !== undefined
        ? input.routesNotApplicable
        : undefined,
  };
}

function sourceGateId(script: string): string {
  const sanitized = script
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return `source-${sanitized || 'gate'}`;
}

export interface ExpandAppOptions {
  readonly environment?: string;
}

/**
 * The lower-level declaration a short one stands for, derived from the repository it sits in.
 *
 * `check` and `test` (and `gates.lifecycle`) are the root package's scripts, `build` is each role's
 * package's (and root's only when roles share one package); a script a role is built with and its
 * package lacks is refused by name, not assumed.
 */
export async function expandApp(
  app: AppDeclaration,
  projectRoot: string,
  options: ExpandAppOptions = {},
): Promise<ManagedApplicationRelease> {
  const environment = options.environment ?? 'production';
  const root = await readAppManifest(projectRoot, '.');
  const gateWhy = 'the release gates every candidate with it';
  const lowered: ApplicationRole[] = [];
  for (const [id, role] of Object.entries(app.roles))
    lowered.push(await lowerRole({ app, id, role, projectRoot, root }));
  const { roles, whole } = sharedPackageRoles(app, lowered);

  const migrate = app.migrate;
  const prismaDir = migrate ? path.posix.join(migrate.dir, 'prisma') : null;
  const prismaSchemaPath =
    migrate?.schema ?? (prismaDir ? `${prismaDir}/schema.prisma` : null);
  const prismaMigrationsRoot = prismaSchemaPath
    ? path.posix.join(path.posix.dirname(prismaSchemaPath), 'migrations')
    : null;
  const prismaWhy = 'prisma() generates its client and deploys its migrations with it';
  const generateCmd = migrate
    ? await resolveAppScriptLocation({
        projectRoot,
        root,
        packageDir: migrate.dir,
        script: 'db:generate',
        why: prismaWhy,
      })
    : null;
  const deployCmd = migrate
    ? await resolveAppScriptLocation({
        projectRoot,
        root,
        packageDir: migrate.dir,
        script: 'db:deploy',
        why: prismaWhy,
      })
    : null;

  const sourceGateScripts = Array.isArray(app.gates?.source) ? app.gates.source : [];
  const universalGates: Array<{ id: string; script: string; execution: 'source' }> =
    sourceGateScripts.map((script) => ({
      id: sourceGateId(script),
      script: requireAppScript(root, script, '.', gateWhy),
      execution: 'source',
    }));

  const [shippingPaths, passport] = await Promise.all([
    app.ship ? Promise.resolve([...app.ship]) : deriveShippingPaths(projectRoot),
    readOptionalAppPassportPlacements(projectRoot),
  ]);
  const derivedTraffic = deriveRoutesAndAvailability({
    app,
    environment,
    placements: passport.placements,
    routesNotApplicable: passport.routesNotApplicable,
  });

  const osIdentity = defaultOsIdentity(app.id);
  const runtime = app.runtime ?? { user: osIdentity, group: osIdentity };

  const input: DefineManagedApplicationReleaseInput = {
    observation: { deploymentId: 'primary', environment },
    application: {
      id: app.id,
      scripts: {
        check: requireAppScript(root, 'check', '.', gateWhy),
        test: requireAppScript(root, 'test', '.', gateWhy),
        ...(whole
          ? {
              build: requireAppScript(
                root,
                'build',
                '.',
                'the release builds the application with it',
              ),
            }
          : {}),
        ...(app.gates?.lifecycle
          ? { lifecycle: requireAppScript(root, app.gates.lifecycle, '.', gateWhy) }
          : {}),
      },
      ...(app.gates?.source === true ? { gateExecution: 'source' } : {}),
      ...(universalGates.length > 0 ? { universalGates } : {}),
      runtime,
      resourceBudget: app.budget ?? DEFAULT_RESOURCE_BUDGET,
      roles,
      ...(derivedTraffic.routes.length > 0 ? { routes: derivedTraffic.routes } : {}),
      ...(whole ?? {}),
      ...(migrate && prismaDir && prismaMigrationsRoot
        ? {
            databaseInputs: [
              `${prismaDir}/**`,
              ...(migrate.config ? [migrate.config] : []),
            ],
            release: {
              migrations: {
                engine: 'prisma',
                root: prismaMigrationsRoot,
                lockFile: `${prismaMigrationsRoot}/migration_lock.toml`,
              },
            },
          }
        : {}),
    },
    project: {
      branch: app.branch,
      stateDirectories: ['logs', 'runtime', ...(app.state ?? [])],
      runtimeErrorSignals: {
        errorLog: [],
        combinedLog: [...(app.errors ?? DEFAULT_RUNTIME_ERRORS)],
      },
      ...(app.env ? { environmentNames: { required: app.env.secret, ports: [] } } : {}),
      ...(app.inputs ? { impact: { ignoredPaths: [...app.inputs.ignore] } } : {}),
      productRelease: {
        target: environment,
        unit: {
          id: app.id,
          kind: 'application',
          manifest: 'package.json',
          changelog: 'CHANGELOG.md',
          tagPrefix: 'v',
          shippingPaths,
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          targets: [environment],
        },
      },
      ...(derivedTraffic.availabilityMeasurement !== undefined
        ? { availabilityMeasurement: derivedTraffic.availabilityMeasurement }
        : derivedTraffic.availabilityMeasurementNotApplicable !== undefined
          ? {
              availabilityMeasurementNotApplicable:
                derivedTraffic.availabilityMeasurementNotApplicable,
            }
          : {}),
      ...(app.onFailedVerification
        ? {
            recovery: {
              verificationFailure: {
                withoutDatabaseChanges: app.onFailedVerification,
                withDatabaseChanges: 'manual',
              },
            },
          }
        : {}),
      commands: {
        install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
        ...(generateCmd
          ? {
              generate: {
                executable: 'bun',
                args: ['run', generateCmd.script],
                ...(generateCmd.cwd !== undefined ? { cwd: generateCmd.cwd } : {}),
              },
            }
          : {}),
      },
      ...(migrate && prismaSchemaPath && deployCmd
        ? {
            database: {
              adapter: createPrismaMigrationAdapter({
                schema: prismaSchemaPath,
                ...(migrate.config !== undefined ? { config: migrate.config } : {}),
                ...(migrate.databaseUrlEnv !== undefined
                  ? { databaseUrlEnv: migrate.databaseUrlEnv }
                  : {}),
                ...(migrate.unsafeSqlPattern !== undefined
                  ? { unsafeSqlPattern: migrate.unsafeSqlPattern }
                  : {}),
                ...(migrate.maintenanceVerdicts !== undefined
                  ? { maintenanceVerdicts: migrate.maintenanceVerdicts }
                  : {}),
                ...(migrate.compatibilityVerdicts !== undefined
                  ? { compatibilityVerdicts: migrate.compatibilityVerdicts }
                  : {}),
              }),
              migrate: {
                executable: 'bun',
                args: ['run', deployCmd.script],
                ...(deployCmd.cwd !== undefined ? { cwd: deployCmd.cwd } : {}),
              },
            },
          }
        : {}),
    },
  };
  return defineManagedApplicationRelease(input);
}
