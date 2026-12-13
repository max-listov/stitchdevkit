import path from 'node:path';
import { createPrismaMigrationAdapter } from '../adapters/prisma-migrations.ts';
import { assertNoGateRunsTwice } from '../contract/component-command-coverage.ts';
import { getRootDirectory } from '../contract/paths.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../managed-application/managed-application-release.ts';
import { appParts, appScriptCommand } from './app-capabilities.ts';
import { appGates } from './app-gates.ts';
import { type AppTree, liveAppTree } from './app-tree.ts';
import {
  type AppPackageManifest,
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

/** The top directory of each cache's state path, which the node keeps across releases. */
function cacheStateRoots(app: AppDeclaration): string[] {
  const statePaths = [
    ...(app.caches?.prepare !== undefined ? [app.caches.prepare.statePath] : []),
    ...(app.caches?.builds ?? []).map((cache) => cache.statePath),
  ];
  return statePaths.map(getRootDirectory);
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
  tree: AppTree;
  root: AppPackageManifest;
}) {
  const { app, tree, root } = input;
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
  const generateLocation = migrate
    ? await resolveAppScriptLocation({
        tree,
        root,
        packageDir: migrate.dir,
        script: 'db:generate',
        why: prismaWhy,
      })
    : null;
  const generateCmd =
    app.generate !== undefined
      ? appScriptCommand(
          root,
          app.generate,
          'the release runs code generation before builds with it',
        )
      : generateLocation !== null
        ? {
            executable: 'bun',
            args: ['run', generateLocation.script],
            ...(generateLocation.cwd !== undefined ? { cwd: generateLocation.cwd } : {}),
          }
        : null;
  const deployCmd = migrate
    ? await resolveAppScriptLocation({
        tree,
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
  /** What the repository is read through; the repository at `projectRoot` by default. */
  readonly tree?: AppTree;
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
  const tree = options.tree ?? liveAppTree(projectRoot);
  const root = await readAppManifest(tree, '.');
  const [expandedRoles, codegen, shippingPaths, passport, parts] = await Promise.all([
    resolveExpandedRoles({ app, tree, root, environment }),
    resolveCodegenAndMigrations({ app, tree, root }),
    app.ship ? Promise.resolve([...app.ship]) : tree.shippingPaths(),
    readOptionalAppPassportPlacements(tree),
    app.parts ? appParts({ parts: app.parts, tree, root }) : [],
  ]);
  const { scripts, ...gates } = await appGates({
    app,
    tree,
    root,
    parts,
    roles: expandedRoles.mode === 'roles' ? expandedRoles.roles : [],
  });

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
        ...(singleRole.interpreter !== undefined
          ? { launcher: singleRole.interpreter }
          : {}),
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
    app.install !== undefined
      ? appScriptCommand(
          root,
          app.install,
          'the release installs every candidate with it',
        )
      : root.scripts?.['install:boundaries'] !== undefined
        ? undefined
        : { executable: 'bun', args: ['install', '--frozen-lockfile'] };
  const declaredCommands = {
    ...(app.preflight !== undefined
      ? {
          preflight: appScriptCommand(
            root,
            app.preflight,
            'the release checks the node before preparing a candidate with it',
          ),
        }
      : {}),
  };
  const resourceLimits =
    singleRole?.resourceLimits !== undefined
      ? { ...app.resourceLimits, ...singleRole.resourceLimits }
      : app.resourceLimits;

  const availabilityMeasurementNotApplicable =
    derivedTraffic.availabilityMeasurement !== undefined
      ? undefined
      : (derivedTraffic.availabilityMeasurementNotApplicable ??
        (singleRole !== null && app.processActivation !== 'zero-downtime'
          ? NON_HTTP_AVAILABILITY_REASON
          : undefined));

  const { migrate, prismaSchemaPath, prismaMigrationsRoot, generateCmd, deployCmd } =
    codegen;
  const releaseTarget = app.releaseTarget ?? environment;

  const input: DefineManagedApplicationReleaseInput = {
    observation: { deploymentId: 'primary', environment },
    ...(app.readiness !== undefined ? { readiness: app.readiness } : {}),
    ...(app.releaseTransition !== undefined
      ? { releaseTransition: app.releaseTransition }
      : {}),
    application: {
      id: app.id,
      scripts: {
        ...scripts,
        ...(rootBuildScript !== undefined ? { build: rootBuildScript } : {}),
      },
      ...gates,
      ...(app.gates?.source === true ? { gateExecution: 'source' } : {}),
      ...(app.universalProbes !== undefined
        ? { universalProbes: app.universalProbes }
        : {}),
      ...(parts.length > 0 ? { parts } : {}),
      ...(resourceLimits !== undefined ? { resourceLimits } : {}),
      runtime,
      resourceBudget: singleRole?.resourceBudget ?? app.budget ?? DEFAULT_RESOURCE_BUDGET,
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
            ...(expandedRoles.role.runtimeStatePaths !== undefined
              ? { runtimeStatePaths: expandedRoles.role.runtimeStatePaths }
              : {}),
            ...(expandedRoles.role.componentDependencies !== undefined
              ? { dependencies: [...expandedRoles.role.componentDependencies] }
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
            databaseInputs:
              migrate.inputs ??
              prismaDatabaseInputs(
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
      ...(app.retainedReleases !== undefined
        ? { retainedReleases: app.retainedReleases }
        : {}),
      ...(app.lockWaitSeconds !== undefined
        ? { lockWaitSeconds: app.lockWaitSeconds }
        : {}),
      ...(app.candidate !== undefined ? { candidate: app.candidate } : {}),
      ...(app.sshAgent !== undefined ? { sshAgent: app.sshAgent } : {}),
      ...(app.processActivation !== undefined
        ? { processActivation: { targetBindingStrategy: app.processActivation } }
        : {}),
      stateDirectories: [
        ...new Set(['logs', 'runtime', ...(app.state ?? []), ...cacheStateRoots(app)]),
      ],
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
        target: releaseTarget,
        unit: {
          id: app.id,
          kind: 'application',
          manifest: 'package.json',
          changelog: 'CHANGELOG.md',
          tagPrefix: 'v',
          shippingPaths,
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
          targets: [releaseTarget],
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
      ...(installCommand !== undefined ||
      generateCmd !== null ||
      Object.keys(declaredCommands).length > 0
        ? {
            commands: {
              ...(installCommand !== undefined ? { install: installCommand } : {}),
              ...(generateCmd !== null ? { generate: generateCmd } : {}),
              ...declaredCommands,
            },
          }
        : {}),
      ...(app.restorePoint !== undefined
        ? {
            restorePoint: appScriptCommand(
              root,
              app.restorePoint,
              'the release takes a restore point before a migration with it',
            ),
          }
        : {}),
      ...(app.content !== undefined ? { content: app.content } : {}),
      ...(app.caches?.prepare !== undefined ? { prepareCache: app.caches.prepare } : {}),
      ...(app.caches?.builds !== undefined
        ? { buildCaches: [...app.caches.builds] }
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
              ...(migrate.ordering !== undefined ? { ordering: migrate.ordering } : {}),
            },
          }
        : {}),
    },
  };
  const release = defineManagedApplicationRelease(input);
  if (app.gates?.graph && release.project.componentCommands)
    assertNoGateRunsTwice(release.project.componentCommands);
  return release;
}
