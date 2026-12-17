import path from 'node:path';
import type { ReleaseProbe } from '../contract/adapters.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  type ApplicationRole,
  ApplicationRoleSchema,
  deploymentProcessPrefix,
} from '../managed-application/application-role.ts';
import {
  bunApiRole,
  nextAppRole,
  telegramBotRole,
} from '../managed-application/role-presets.ts';
import { partsByDir, splitWorkspaceDependencies } from './app-capabilities.ts';
import { type AppRole, appHealthSpec } from './app-schemas.ts';
import type { AppTree } from './app-tree.ts';
import {
  type AppPackageManifest,
  readAppManifest,
  requireAppScript,
  transitiveWorkspaceInputs,
} from './app-workspace.ts';
import type { AppDeclaration } from './define-app.ts';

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
  tree: AppTree;
  root: AppPackageManifest;
  singleAppRole: boolean;
}): Promise<ApplicationRole> {
  const { app, id, role, singleAppRole } = input;
  const own = role.dir === '.' ? input.root : await readAppManifest(input.tree, role.dir);
  const why = `the release builds role ${id} with it`;
  const perRole = app.gates?.perRole;
  const runsGate = (script: 'check' | 'test') =>
    role.dir !== '.' &&
    own.scripts?.[script] !== undefined &&
    (Array.isArray(perRole) ? perRole.includes(script) : perRole !== false);
  const scripts = {
    build: requireAppScript(own, 'build', role.dir, why),
    ...(runsGate('check') ? { check: 'check' } : {}),
    ...(runsGate('test') ? { test: 'test' } : {}),
  };
  const workspaces =
    role.dir === '.'
      ? []
      : await transitiveWorkspaceInputs({
          tree: input.tree,
          root: input.root,
          roleDir: role.dir,
          roleManifest: own,
        });
  const dirInputs = role.dir === '.' ? ['src/**'] : [`${role.dir}/**`];
  const workspace = splitWorkspaceDependencies(workspaces, partsByDir(app.parts));
  const inputs = [
    ...new Set([
      ...dirInputs,
      ...workspace.inputs,
      ...(role.inputs ?? []),
      'package.json',
      'bun.lock',
    ]),
  ];
  const mergedEnv = { ...(app.env?.plain ?? {}), ...(role.env ?? {}) };
  const defaultTelegramResource = singleAppRole
    ? `telegram-polling:${app.id}`
    : `telegram-polling:${app.id}-${id}`;
  const common = {
    id,
    dir: role.dir,
    inputs,
    scripts,
    logs: role.logs ?? roleLogs(id),
    ...(role.launcher !== undefined ? { interpreter: role.launcher } : {}),
    ...(role.budget !== undefined ? { resourceBudget: role.budget } : {}),
    ...(role.runtimeStatePaths !== undefined
      ? { runtimeStatePaths: role.runtimeStatePaths }
      : {}),
    ...(Object.keys(mergedEnv).length > 0 ? { environment: mergedEnv } : {}),
    ...(role.unit !== undefined ? { unit: role.unit } : {}),
    ...(role.entry !== undefined ? { entrypoint: role.entry } : {}),
    ...(role.args !== undefined ? { args: [...role.args] } : {}),
    ...(role.stopMs !== undefined ? { stopTimeoutMs: role.stopMs } : {}),
    ...(role.probes !== undefined ? { probes: [...role.probes] } : {}),
    ...(role.componentProbes !== undefined
      ? { componentProbes: [...role.componentProbes] }
      : {}),
    ...(role.resourceLimits !== undefined ? { resourceLimits: role.resourceLimits } : {}),
    ...(role.singleInstance !== undefined ? { singleInstance: role.singleInstance } : {}),
    ...(workspace.parts.length > 0 ? { componentDependencies: workspace.parts } : {}),
  };
  switch (role.preset) {
    case 'bunApi': {
      const health = appHealthSpec(role.health);
      const exclusiveResource =
        role.exclusiveResource ?? (role.polls ? defaultTelegramResource : undefined);
      return bunApiRole({
        ...common,
        ...(role.readiness !== undefined ? { readinessProbeId: role.readiness } : {}),
        portEnvironmentName: role.portEnvironmentName,
        healthPath: health.path,
        ...(health.json !== undefined ? { healthJson: health.json } : {}),
        ...(health.headers !== undefined ? { healthHeaders: health.headers } : {}),
        ...(health.timeoutMs !== undefined
          ? { readinessTimeoutMs: health.timeoutMs }
          : {}),
        ...(exclusiveResource !== undefined ? { exclusiveResource } : {}),
      });
    }
    case 'nextApp': {
      const health = appHealthSpec(role.health);
      return nextAppRole({
        ...common,
        ...(role.readiness !== undefined ? { readinessProbeId: role.readiness } : {}),
        portEnvironmentName: role.portEnvironmentName,
        healthPath: health.path,
        ...(health.json !== undefined ? { healthJson: health.json } : {}),
        ...(health.headers !== undefined ? { healthHeaders: health.headers } : {}),
        ...(health.timeoutMs !== undefined
          ? { readinessTimeoutMs: health.timeoutMs }
          : {}),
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
        exclusiveResource: role.exclusiveResource ?? defaultTelegramResource,
        ...(role.apiRoot !== undefined ? { apiRoot: role.apiRoot } : {}),
        ...(role.apiRootEnv !== undefined ? { apiRootEnv: role.apiRootEnv } : {}),
        ...(role.readiness !== undefined ? { readiness: role.readiness } : {}),
      });
    case 'bunWorker': {
      const exclusiveResource =
        role.exclusiveResource ?? (role.polls ? defaultTelegramResource : undefined);
      const { dir, ...fields } = common;
      return ApplicationRoleSchema.parse({
        ...fields,
        entrypoint: role.entry ?? path.posix.join(role.dir, 'dist/index.js'),
        packageRoot: dir,
        cwd: dir,
        outputs: [path.posix.join(role.dir, 'dist')],
        ...(exclusiveResource !== undefined
          ? { exclusive: { resource: exclusiveResource } }
          : {}),
      });
    }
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

function assertSingleAppRoleSupported(app: AppDeclaration, role: AppRole): void {
  if (role.preset === 'bunApi' || role.preset === 'nextApp') {
    throw new ReleaseRefusal(
      'app-single-role-unsupported',
      `single-role app identity (role key "${app.id}" matching app.id) applies to non-HTTP single-package roles; name the HTTP role explicitly (for example api or web) and set unit if you need a custom systemd unit name`,
    );
  }
  if (role.dir !== '.') {
    throw new ReleaseRefusal(
      'app-single-role-unsupported',
      `single-role app identity (role key "${app.id}" matching app.id) requires dir: "."; use a distinct role key for subpackage roles`,
    );
  }
  if (
    Object.keys(app.env?.plain ?? {}).length > 0 ||
    Object.keys(role.env ?? {}).length > 0
  ) {
    throw new ReleaseRefusal(
      'app-single-role-unsupported',
      `single-role app identity (role key "${app.id}" matching app.id) cannot carry plain role environment variables; use a distinct role key or declare the release with defineManagedApplicationRelease`,
    );
  }
  if (role.stopMs !== undefined) {
    throw new ReleaseRefusal(
      'app-single-role-unsupported',
      `single-role app identity (role key "${app.id}" matching app.id) uses top-level shutdown instead of role.stopMs`,
    );
  }
  if (role.componentProbes !== undefined) {
    throw new ReleaseRefusal(
      'app-single-role-unsupported',
      `single-role app identity (role key "${app.id}" matching app.id) cannot declare role.componentProbes; declare universalProbes at the top level or use a distinct role key`,
    );
  }
}

/**
 * Lowers `app.roles` into either the single-role application shorthand (when the sole role key
 * matches `app.id`, preserving `<app.id>` process, unit, component and probe identity) or a
 * multi-role list with shared-package component collapsing.
 */
export async function resolveExpandedRoles(input: {
  app: AppDeclaration;
  tree: AppTree;
  root: AppPackageManifest;
  environment: string;
}): Promise<
  | {
      readonly mode: 'single-app';
      readonly role: ApplicationRole;
      readonly probes: readonly ReleaseProbe[];
    }
  | {
      readonly mode: 'roles';
      readonly roles: readonly ApplicationRole[];
      readonly whole?: { readonly inputs: string[]; readonly outputs: string[] };
    }
> {
  const { app, tree, root, environment } = input;
  const entries = Object.entries(app.roles);
  const singleEntry =
    entries.length === 1 && entries[0]?.[0] === app.id ? entries[0] : undefined;
  if (singleEntry !== undefined) {
    const [id, role] = singleEntry;
    assertSingleAppRoleSupported(app, role);
    const lowered = await lowerRole({
      app,
      id,
      role,
      tree,
      root,
      singleAppRole: true,
    });
    const prefix = deploymentProcessPrefix(app.id, {
      deploymentId: 'primary',
      environment,
    });
    const probes: ReleaseProbe[] = (lowered.probes ?? []).map((probe) =>
      probe.phase === 'pre-activation' || probe.process !== undefined
        ? probe
        : { ...probe, process: prefix },
    );
    return { mode: 'single-app', role: lowered, probes };
  }

  const lowered: ApplicationRole[] = [];
  for (const [id, role] of entries) {
    lowered.push(
      await lowerRole({
        app,
        id,
        role,
        tree,
        root,
        singleAppRole: false,
      }),
    );
  }
  const { roles, whole } = sharedPackageRoles(app, lowered);
  return {
    mode: 'roles',
    roles,
    ...(whole !== undefined ? { whole } : {}),
  };
}
