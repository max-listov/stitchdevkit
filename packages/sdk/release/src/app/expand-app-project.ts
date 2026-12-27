import { getRootDirectory } from '../contract/paths.ts';
import type { DefineManagedApplicationReleaseInput } from '../managed-application/managed-application-release.ts';
import { appScriptCommand } from './app-capabilities.ts';
import type { LoweredApp } from './app-static-sites.ts';
import { UNVERSIONED_APP_REASON } from './app-version.ts';
import type { AppPackageManifest } from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';
import type { AppDatabase } from './expand-app-database.ts';
import type { resolveExpandedRoles } from './expand-app-roles.ts';
import type { deriveRoutesAndAvailability } from './expand-app-traffic.ts';

const DEFAULT_RUNTIME_ERRORS = [
  '\\bUnhandledPromiseRejection\\b',
  '\\bReferenceError\\b',
];

const NON_HTTP_AVAILABILITY_REASON =
  'Non-HTTP managed application roles expose no HTTP availability endpoint';

/** The top directory of each cache's state path, which the node keeps across releases. */
function cacheStateRoots(app: LoweredApp): string[] {
  const statePaths = [
    ...(app.caches?.prepare !== undefined ? [app.caches.prepare.statePath] : []),
    ...(app.caches?.builds ?? []).map((cache) => cache.statePath),
  ];
  return statePaths.map(getRootDirectory);
}

/** What the release of any application says of its branch, its versions and what a node keeps of it. */
export function sharedProjectInput(input: {
  app: Omit<AppDeclaration, 'roles'>;
  environment: string;
  targets: readonly string[];
  shippingPaths: readonly string[];
  versioned: boolean;
}) {
  const { app, environment, targets, shippingPaths, versioned } = input;
  const releaseTarget = app.releaseTarget ?? environment;
  return {
    branch: app.branch,
    ...(app.epochs !== undefined ? { epochs: app.epochs } : {}),
    ...(app.retention !== undefined ? { retention: app.retention } : {}),
    ...(app.retainedReleases !== undefined
      ? { retainedReleases: app.retainedReleases }
      : {}),
    ...(app.lockWaitSeconds !== undefined
      ? { lockWaitSeconds: app.lockWaitSeconds }
      : {}),
    ...(app.candidate !== undefined ? { candidate: app.candidate } : {}),
    ...(app.sshAgent !== undefined ? { sshAgent: app.sshAgent } : {}),
    ...(app.inputs ? { impact: { ignoredPaths: [...app.inputs.ignore] } } : {}),
    ...(versioned
      ? {
          productRelease: {
            target: releaseTarget,
            unit: {
              id: app.id,
              kind: 'application' as const,
              manifest: 'package.json',
              changelog: 'CHANGELOG.md',
              tagPrefix: 'v',
              shippingPaths: [...shippingPaths],
              versionStrategy: { kind: 'calendar' as const, timeZone: 'UTC' as const },
              ...(app.summaryPolicy !== undefined
                ? { summaryPolicy: app.summaryPolicy }
                : {}),
              targets: [...targets],
            },
          },
        }
      : { productReleaseNotApplicable: UNVERSIONED_APP_REASON }),
  };
}

/** The command that installs a candidate; absent when the repository holds the script a release runs by convention. */
export function declaredInstallCommand(
  app: Pick<AppDeclaration, 'install'>,
  root: AppPackageManifest,
) {
  if (app.install !== undefined)
    return appScriptCommand(
      root,
      app.install,
      'the release installs every candidate with it',
    );
  return root.scripts?.['install:boundaries'] !== undefined
    ? undefined
    : { executable: 'bun', args: ['install', '--frozen-lockfile'] };
}

export function buildProjectInput(input: {
  app: LoweredApp;
  environment: string;
  targets: readonly string[];
  root: AppPackageManifest;
  shippingPaths: string[];
  versioned: boolean;
  expandedRoles: Awaited<ReturnType<typeof resolveExpandedRoles>>;
  database: AppDatabase;
  derivedTraffic: ReturnType<typeof deriveRoutesAndAvailability>;
}): DefineManagedApplicationReleaseInput['project'] {
  const {
    app,
    environment,
    targets,
    root,
    shippingPaths,
    versioned,
    expandedRoles,
    database,
    derivedTraffic,
  } = input;
  const singleRole = expandedRoles.mode === 'single-app' ? expandedRoles.role : null;
  const installCommand = declaredInstallCommand(app, root);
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
  const availabilityMeasurementNotApplicable =
    derivedTraffic.availabilityMeasurement !== undefined
      ? undefined
      : (derivedTraffic.availabilityMeasurementNotApplicable ??
        (singleRole !== null && app.processActivation !== 'zero-downtime'
          ? NON_HTTP_AVAILABILITY_REASON
          : undefined));
  const combinedProbes = [
    ...(expandedRoles.mode === 'single-app' ? expandedRoles.probes : []),
    ...(app.probes ?? []),
  ];
  return {
    ...sharedProjectInput({ app, environment, targets, shippingPaths, versioned }),
    ...(app.processActivation !== undefined
      ? { processActivation: { targetBindingStrategy: app.processActivation } }
      : {}),
    stateDirectories: [
      ...new Set([
        'logs',
        'runtime',
        ...(app.state ?? []),
        ...database.stateDirectories,
        ...cacheStateRoots(app),
      ]),
    ],
    runtimeErrorSignals: {
      errorLog: [],
      combinedLog: [...(app.errors ?? DEFAULT_RUNTIME_ERRORS)],
    },
    ...(app.env ? { environmentNames: { required: app.env.secret, ports: [] } } : {}),
    ...(combinedProbes.length > 0 ? { probes: combinedProbes } : {}),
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
    database.generate !== undefined ||
    Object.keys(declaredCommands).length > 0
      ? {
          commands: {
            ...(installCommand !== undefined ? { install: installCommand } : {}),
            ...(database.generate !== undefined ? { generate: database.generate } : {}),
            ...declaredCommands,
          },
        }
      : {}),
    ...(database.restorePoint !== undefined
      ? { restorePoint: database.restorePoint }
      : {}),
    ...(app.content !== undefined ? { content: app.content } : {}),
    ...(app.caches?.prepare !== undefined ? { prepareCache: app.caches.prepare } : {}),
    ...(app.caches?.builds !== undefined ? { buildCaches: [...app.caches.builds] } : {}),
    ...(database.database !== undefined ? { database: database.database } : {}),
  };
}
