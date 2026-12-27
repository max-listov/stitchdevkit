import { assertNoGateRunsTwice } from '../contract/component-command-coverage.ts';
import type { ManagedApplicationPart } from '../managed-application/managed-application-parts.ts';
import {
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
  type ManagedApplicationRelease,
} from '../managed-application/managed-application-release.ts';
import { appParts } from './app-capabilities.ts';
import { resolveAppForEnvironment } from './app-environments.ts';
import { appGates } from './app-gates.ts';
import { type LoweredApp, withSitesAsParts } from './app-static-sites.ts';
import { type AppTree, liveAppTree } from './app-tree.ts';
import { appIsVersioned } from './app-version.ts';
import {
  type AppPackageManifest,
  readAppManifest,
  readOptionalAppPassportPlacements,
  requireAppScript,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';
import { type AppDatabase, resolveAppDatabase } from './expand-app-database.ts';
import { buildProjectInput } from './expand-app-project.ts';
import { resolveExpandedRoles } from './expand-app-roles.ts';
import { deriveRoutesAndAvailability } from './expand-app-traffic.ts';

const DEFAULT_RESOURCE_BUDGET = { memoryMb: 512, cpuPercent: 100 };

function defaultOsIdentity(appId: string): string {
  return /^[0-9]/.test(appId) ? `app-${appId}` : appId;
}

function buildApplicationInput(input: {
  app: LoweredApp;
  root: AppPackageManifest;
  expandedRoles: Awaited<ReturnType<typeof resolveExpandedRoles>>;
  database: AppDatabase;
  gatesResult: Awaited<ReturnType<typeof appGates>>;
  derivedTraffic: ReturnType<typeof deriveRoutesAndAvailability>;
  parts: readonly ManagedApplicationPart[];
}): DefineManagedApplicationReleaseInput['application'] {
  const { app, root, expandedRoles, database, gatesResult, derivedTraffic, parts } =
    input;
  const { scripts, ...gates } = gatesResult;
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
  const resourceLimits =
    singleRole?.resourceLimits !== undefined
      ? { ...app.resourceLimits, ...singleRole.resourceLimits }
      : app.resourceLimits;
  return {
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
    ...(parts.length > 0 ? { parts: [...parts] } : {}),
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
          ...(expandedRoles.role.singleInstance !== undefined
            ? { singleInstance: expandedRoles.role.singleInstance }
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
    ...database.application,
  };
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
  declaredApp: AppDeclaration,
  projectRoot: string,
  options: ExpandAppOptions = {},
): Promise<ManagedApplicationRelease> {
  const resolved = resolveAppForEnvironment(declaredApp, options.environment);
  const { environment, targets } = resolved;
  const app = withSitesAsParts(resolved.app);
  const tree = options.tree ?? liveAppTree(projectRoot);
  const root = await readAppManifest(tree, '.');
  const [expandedRoles, database, shippingPaths, passport, parts, versioned] =
    await Promise.all([
      resolveExpandedRoles({ app, tree, root, environment }),
      resolveAppDatabase(app, { tree, root }),
      app.ship ? Promise.resolve([...app.ship]) : tree.shippingPaths(),
      readOptionalAppPassportPlacements(tree),
      app.parts ? appParts({ parts: app.parts, tree, root }) : [],
      appIsVersioned(app, { tree, root }),
    ]);
  const gatesResult = await appGates({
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

  const input: DefineManagedApplicationReleaseInput = {
    observation: { deploymentId: 'primary', environment },
    ...(app.readiness !== undefined ? { readiness: app.readiness } : {}),
    ...(app.releaseTransition !== undefined
      ? { releaseTransition: app.releaseTransition }
      : {}),
    application: buildApplicationInput({
      app,
      root,
      expandedRoles,
      database,
      gatesResult,
      derivedTraffic,
      parts,
    }),
    project: buildProjectInput({
      app,
      environment,
      targets,
      root,
      shippingPaths,
      versioned,
      expandedRoles,
      database,
      derivedTraffic,
    }),
  };
  const release = defineManagedApplicationRelease(input);
  if (app.gates?.graph && release.project.componentCommands)
    assertNoGateRunsTwice(release.project.componentCommands);
  return release;
}
