import path from 'node:path';
import { createPrismaMigrationAdapter } from '../adapters/prisma-migrations.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../managed-application/managed-application-release.ts';
import {
  type AppPackageManifest,
  deriveShippingPaths,
  readAppManifest,
  readOptionalAppPassportPlacements,
  requireAppScript,
  resolveAppScriptLocation,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';
import { resolveExpandedRoles } from './expand-app-roles.ts';
import { deriveRoutesAndAvailability } from './expand-app-traffic.ts';

const DEFAULT_RUNTIME_ERRORS = [
  '\\bUnhandledPromiseRejection\\b',
  '\\bReferenceError\\b',
];

const DEFAULT_RESOURCE_BUDGET = { memoryMb: 512, cpuPercent: 100 };

const NON_HTTP_AVAILABILITY_REASON =
  'Non-HTTP managed application roles expose no HTTP availability endpoint';

function defaultOsIdentity(appId: string): string {
  return /^[0-9]/.test(appId) ? `app-${appId}` : appId;
}

function sourceGateId(script: string): string {
  const sanitized = script
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return `source-${sanitized || 'gate'}`;
}

function prismaDatabaseInputs(
  prismaSchemaPath: string,
  prismaMigrationsRoot: string,
  config?: string,
): string[] {
  const normalizedSchema = path.posix.normalize(prismaSchemaPath);
  const schemaDir = path.posix.dirname(normalizedSchema);
  const inputs =
    schemaDir === '.' || schemaDir === ''
      ? [normalizedSchema, `${prismaMigrationsRoot}/**`]
      : [`${schemaDir}/**`];
  if (config && !inputs.includes(config)) inputs.push(config);
  return inputs;
}

async function resolveCodegenAndMigrations(input: {
  app: AppDeclaration;
  projectRoot: string;
  root: AppPackageManifest;
}) {
  const { app, projectRoot, root } = input;
  const migrate = app.migrate;
  const prismaSchemaPath = migrate
    ? path.posix.normalize(
        migrate.schema ?? path.posix.join(migrate.dir, 'prisma', 'schema.prisma'),
      )
    : null;
  const prismaMigrationsRoot = prismaSchemaPath
    ? path.posix.join(path.posix.dirname(prismaSchemaPath), 'migrations')
    : null;
  const prismaWhy = 'prisma() generates its client and deploys its migrations with it';
  const generateCmd =
    app.generate !== undefined
      ? {
          script: requireAppScript(
            root,
            app.generate,
            '.',
            'the release runs code generation before builds with it',
          ),
          cwd: undefined,
        }
      : migrate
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
  return { migrate, prismaSchemaPath, prismaMigrationsRoot, generateCmd, deployCmd };
}

export interface ExpandAppOptions {
  readonly environment?: string;
}

/**
 * The lower-level declaration a short one stands for, derived from the repository it sits in.
 *
 * `check` and `test` (and `gates.lifecycle`) are the root package's scripts, `build` is each role's
 * package's (and root's only when roles share one package or single-role app identity is used); a
 * script a role is built with and its package lacks is refused by name, not assumed.
 */
export async function expandApp(
  app: AppDeclaration,
  projectRoot: string,
  options: ExpandAppOptions = {},
): Promise<ManagedApplicationRelease> {
  const environment = options.environment ?? 'production';
  const root = await readAppManifest(projectRoot, '.');
  const gateWhy = 'the release gates every candidate with it';

  const [expandedRoles, codegen, shippingPaths, passport] = await Promise.all([
    resolveExpandedRoles({ app, projectRoot, root, environment }),
    resolveCodegenAndMigrations({ app, projectRoot, root }),
    app.ship ? Promise.resolve([...app.ship]) : deriveShippingPaths(projectRoot),
    readOptionalAppPassportPlacements(projectRoot),
  ]);

  const sourceGateScripts = Array.isArray(app.gates?.source) ? app.gates.source : [];
  const universalGates: Array<{ id: string; script: string; execution: 'source' }> =
    sourceGateScripts.map((script) => ({
      id: sourceGateId(script),
      script: requireAppScript(root, script, '.', gateWhy),
      execution: 'source',
    }));

  const derivedTraffic = deriveRoutesAndAvailability({
    app,
    environment,
    placements: passport.placements,
    routesNotApplicable: passport.routesNotApplicable,
  });

  const osIdentity = defaultOsIdentity(app.id);
  const baseRuntime = app.runtime ?? { user: osIdentity, group: osIdentity };
  const singleRole = expandedRoles.mode === 'single-app' ? expandedRoles.role : null;
  const runtime = singleRole
    ? {
        ...baseRuntime,
        ...(singleRole.unit !== undefined ? { unit: singleRole.unit } : {}),
        ...(singleRole.args !== undefined ? { args: [...singleRole.args] } : {}),
        ...(singleRole.readiness !== undefined ? { probe: singleRole.readiness } : {}),
      }
    : baseRuntime;

  const needsRootBuild =
    singleRole !== null ||
    (expandedRoles.mode === 'roles' && expandedRoles.whole !== undefined);
  const rootBuildScript = needsRootBuild
    ? (singleRole?.scripts?.build ??
      requireAppScript(root, 'build', '.', 'the release builds the application with it'))
    : undefined;

  const installCommand =
    root.scripts?.['install:boundaries'] !== undefined
      ? undefined
      : { executable: 'bun', args: ['install', '--frozen-lockfile'] };

  const availabilityMeasurementNotApplicable =
    derivedTraffic.availabilityMeasurement !== undefined
      ? undefined
      : (derivedTraffic.availabilityMeasurementNotApplicable ??
        (singleRole !== null && app.processActivation !== 'zero-downtime'
          ? NON_HTTP_AVAILABILITY_REASON
          : undefined));

  const { migrate, prismaSchemaPath, prismaMigrationsRoot, generateCmd, deployCmd } =
    codegen;

  const input: DefineManagedApplicationReleaseInput = {
    observation: { deploymentId: 'primary', environment },
    ...(app.releaseTransition !== undefined
      ? { releaseTransition: app.releaseTransition }
      : {}),
    application: {
      id: app.id,
      scripts: {
        check: requireAppScript(root, 'check', '.', gateWhy),
        test: requireAppScript(root, 'test', '.', gateWhy),
        ...(rootBuildScript !== undefined ? { build: rootBuildScript } : {}),
        ...(app.gates?.lifecycle
          ? { lifecycle: requireAppScript(root, app.gates.lifecycle, '.', gateWhy) }
          : {}),
      },
      ...(app.gates?.source === true ? { gateExecution: 'source' } : {}),
      ...(universalGates.length > 0 ? { universalGates } : {}),
      ...(app.resourceLimits !== undefined ? { resourceLimits: app.resourceLimits } : {}),
      runtime,
      resourceBudget: app.budget ?? DEFAULT_RESOURCE_BUDGET,
      ...(app.stateExporter !== undefined ? { stateExporter: app.stateExporter } : {}),
      ...(app.shutdown !== undefined ? { shutdown: app.shutdown } : {}),
      ...(expandedRoles.mode === 'single-app'
        ? {
            entrypoint: expandedRoles.role.entrypoint,
            ...(expandedRoles.role.inputs !== undefined
              ? { inputs: [...expandedRoles.role.inputs] }
              : {}),
            ...(expandedRoles.role.outputs !== undefined
              ? { outputs: [...expandedRoles.role.outputs] }
              : {}),
            ...(expandedRoles.role.exclusive !== undefined
              ? { exclusive: expandedRoles.role.exclusive }
              : {}),
            ...(expandedRoles.role.logs !== undefined
              ? { logs: expandedRoles.role.logs }
              : {}),
            roles: [],
          }
        : {
            roles: [...expandedRoles.roles],
            ...(expandedRoles.whole ?? {}),
          }),
      ...(derivedTraffic.routes.length > 0 ? { routes: derivedTraffic.routes } : {}),
      ...(migrate && prismaSchemaPath && prismaMigrationsRoot
        ? {
            databaseInputs: prismaDatabaseInputs(
              prismaSchemaPath,
              prismaMigrationsRoot,
              migrate.config,
            ),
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
      ...(app.sshAgent !== undefined ? { sshAgent: app.sshAgent } : {}),
      ...(app.processActivation !== undefined
        ? { processActivation: { targetBindingStrategy: app.processActivation } }
        : {}),
      stateDirectories: ['logs', 'runtime', ...(app.state ?? [])],
      runtimeErrorSignals: {
        errorLog: [],
        combinedLog: [...(app.errors ?? DEFAULT_RUNTIME_ERRORS)],
      },
      ...(app.env ? { environmentNames: { required: app.env.secret, ports: [] } } : {}),
      ...(app.inputs ? { impact: { ignoredPaths: [...app.inputs.ignore] } } : {}),
      ...(expandedRoles.mode === 'single-app' && expandedRoles.probes.length > 0
        ? { probes: [...expandedRoles.probes] }
        : {}),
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
        : availabilityMeasurementNotApplicable !== undefined
          ? { availabilityMeasurementNotApplicable }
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
      ...(installCommand !== undefined || generateCmd !== null
        ? {
            commands: {
              ...(installCommand !== undefined ? { install: installCommand } : {}),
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
          }
        : {}),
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
