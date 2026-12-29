import path from 'node:path';
import { readTextOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  type AppRole,
  appHealthSpec,
  isHttpRole,
  isStaticSite,
} from '../app/app-schemas.ts';
import { type AppDeclaration, AppDeclarationSchema } from '../app/define-app.ts';
import { roleAddressEnvironment } from '../app/role-addresses.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type DevStandCommand,
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  defineDevStand,
  formatDevStandZodIssues,
} from './contract.ts';
import { appStandAddresses } from './from-app-addresses.ts';
import { standDatabase } from './from-app-database.ts';
import {
  listeningPortEnvironmentName,
  resolveAppDevelopmentPorts,
} from './from-app-ports.ts';
import { extractDevStandLifecycle } from './lifecycle-contract.ts';
import type { DevStandPage } from './open-page.ts';
import {
  type DevStandDeploymentEnvironment,
  devStandRoleSupportsPlatform,
  isDarwinOnlyDevStandRole,
} from './platform-schemas.ts';

const SHELL_METACHAR_RE = /[|&;<>`$()]/;
const DEVKIT_DEV_INVOCATION_RE =
  /(?:^|[\s;&|()])(?:(?:[^\s;&|()]*\/)?devkit\s+dev(?:\s|$)|(?:[^\s;&|()]*\/)?devkit-dev(?:\s|$))/u;
const PACKAGE_RUN_SCRIPT_RE = /^(?:bun|npm)\s+run\s+([a-zA-Z0-9:._-]+)(?:\s|$)/u;

function invokesDevkitDev(command: string): boolean {
  return DEVKIT_DEV_INVOCATION_RE.test(command);
}

function scriptInvokesDevkitDev(
  script: string,
  scripts: Readonly<Record<string, string>>,
  seen: Set<string> = new Set(),
): boolean {
  if (invokesDevkitDev(script)) return true;
  const match = PACKAGE_RUN_SCRIPT_RE.exec(script.trim());
  const target = match?.[1];
  if (!target || seen.has(target)) return false;
  const targetScript = scripts[target];
  if (targetScript === undefined) return false;
  seen.add(target);
  return scriptInvokesDevkitDev(targetScript, scripts, seen);
}

function commandInvokesDevkitDev(
  command: DevStandCommand,
  scripts: Readonly<Record<string, string>>,
): boolean {
  const rendered = [command.executable, ...command.args].join(' ');
  if (invokesDevkitDev(rendered)) return true;
  const execBase = path.basename(command.executable);
  if (
    (execBase === 'bun' || execBase === 'npm') &&
    command.args[0] === 'run' &&
    typeof command.args[1] === 'string'
  ) {
    const targetScript = scripts[command.args[1]];
    if (targetScript !== undefined && scriptInvokesDevkitDev(targetScript, scripts)) {
      return true;
    }
  }
  return false;
}

/** Whether an evaluated module export is a `defineApp(...)` declaration (`devkit-app/v1`). */
export function isAppDeclarationCandidate(candidate: unknown): boolean {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    Reflect.get(candidate, 'kind') === 'devkit-app/v1'
  );
}

/** The reservation identity a `defineApp` stand owns in the node's reservation registry. */
function devStandIdentityForApp(
  appId: string,
  environment: DevStandDeploymentEnvironment = 'development',
): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId: appId,
    deploymentId: 'dev',
    environment,
  };
}

function splitCommandLine(command: string, roleId: string): DevStandCommand {
  const trimmed = command.trim();
  if (trimmed.length === 0) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `role "${roleId}" dev command must not be empty`,
    );
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-executable-unsafe',
      `role "${roleId}" dev command "${trimmed}" contains shell operators; pass a direct executable and arguments`,
    );
  }
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of trimmed) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (quote !== null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `role "${roleId}" dev command has an unterminated quote`,
    );
  }
  if (current.length > 0) tokens.push(current);
  const [executable, ...args] = tokens;
  if (!executable) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `role "${roleId}" dev command must name an executable`,
    );
  }
  return { executable, args };
}

async function readRolePackageScripts(
  projectRoot: string,
  roleDir: string,
): Promise<Record<string, string>> {
  const raw = await readTextOrNull(path.join(projectRoot, roleDir, 'package.json'));
  if (raw === null) return {};
  const parsed = parseJsonOrNull(raw);
  if (typeof parsed !== 'object' || parsed === null) return {};
  const scripts = Reflect.get(parsed, 'scripts');
  if (typeof scripts !== 'object' || scripts === null) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(scripts)) {
    if (typeof value === 'string') result[key] = value;
  }
  return result;
}

async function defaultBunSourceEntry(
  projectRoot: string,
  role: AppRole,
): Promise<string> {
  if (!isStaticSite(role) && role.entry !== undefined) {
    const base = path.posix.basename(role.entry).replace(/\.(?:m?js|cjs)$/u, '.ts');
    const candidate = path.posix.join('src', base);
    const stat = await statOrNull(path.join(projectRoot, role.dir, candidate));
    if (stat?.isFile()) return candidate;
  }
  return 'src/index.ts';
}

async function resolveRoleDevCommand(input: {
  projectRoot: string;
  roleId: string;
  role: AppRole;
  declaredCommand: string | { executable: string; args: string[] } | undefined;
  /** DevKit starts the program again itself, so the command must not watch. */
  reloads: boolean;
}): Promise<DevStandCommand> {
  const { projectRoot, roleId, role, declaredCommand, reloads } = input;
  const scripts = await readRolePackageScripts(projectRoot, role.dir);
  if (declaredCommand !== undefined) {
    if (typeof declaredCommand !== 'string') {
      const command = {
        executable: declaredCommand.executable,
        args: [...declaredCommand.args],
      };
      if (commandInvokesDevkitDev(command, scripts)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-declaration-invalid',
          `role "${roleId}" dev command invokes devkit dev recursively; point role.dev.command at the role's underlying dev process instead`,
        );
      }
      return command;
    }
    const trimmed = declaredCommand.trim();
    if (!/\s/.test(trimmed) && scripts[trimmed] !== undefined) {
      if (scriptInvokesDevkitDev(scripts[trimmed], scripts)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-declaration-invalid',
          `role "${roleId}" dev command "${trimmed}" runs package script "${trimmed}" ("${scripts[trimmed]}") which invokes devkit dev recursively; point role.dev.command at the role's underlying dev process instead`,
        );
      }
      return { executable: 'bun', args: ['run', trimmed] };
    }
    const command = splitCommandLine(trimmed, roleId);
    if (commandInvokesDevkitDev(command, scripts)) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `role "${roleId}" dev command "${trimmed}" invokes devkit dev recursively; point role.dev.command at the role's underlying dev process instead`,
      );
    }
    return command;
  }
  if (
    !reloads &&
    scripts.dev !== undefined &&
    !scriptInvokesDevkitDev(scripts.dev, scripts)
  ) {
    return { executable: 'bun', args: ['run', 'dev'] };
  }
  if (role.preset === 'nextApp') {
    return { executable: 'bun', args: ['x', '--no-install', 'next', 'dev'] };
  }
  if (isStaticSite(role)) {
    const page = await statOrNull(path.join(projectRoot, role.dir, 'index.html'));
    if (!page?.isFile())
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `site "${roleId}" has neither a "dev" script in ${role.dir}/package.json nor ${path.posix.join(role.dir, 'index.html')} for Bun to serve; add one of them`,
      );
    /* Bun reads the pattern itself and serves each page at its address, rebuilding it on change. */
    return { executable: 'bun', args: ['./**/*.html', '--hostname=127.0.0.1'] };
  }
  const sourceEntry = await defaultBunSourceEntry(projectRoot, role);
  return { executable: 'bun', args: [...(reloads ? [] : ['--watch']), sourceEntry] };
}

/**
 * Derive a full `DevStandDeclaration` directly from a `devkit.config.ts` (`defineApp`) export.
 *
 * Listening roles (`bunApi`, `nextApp`, `staticSite`) receive node-reserved ports under `profile: 'development'`
 * and automatic loopback HTTP readiness checks built from the reserved port and each role's `health`.
 */
export async function devStandFromApp(input: {
  candidate: unknown;
  projectRoot: string;
  stateRoot: string;
  policyDir: string;
  persistReservations: boolean;
  platform?: NodeJS.Platform;
}): Promise<{
  declaration: DevStandDeclaration;
  identity: ReleaseObservationIdentity;
  issuedPorts: Record<string, number>;
  page: DevStandPage | null;
}> {
  const parsed = AppDeclarationSchema.safeParse(input.candidate);
  if (!parsed.success) {
    throw new DevStandRunnerRefusal(
      'dev-stand-declaration-invalid',
      `devkit.config.ts is not a valid defineApp declaration: ${formatDevStandZodIssues(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  const app: AppDeclaration = parsed.data;
  const hostPlatform = input.platform ?? process.platform;
  const allRoleEntries = Object.entries(app.roles);
  const roleEntries = allRoleEntries.filter(([, role]) => {
    const devConfig = typeof role.dev === 'object' ? role.dev : undefined;
    return devStandRoleSupportsPlatform(
      { platforms: devConfig?.platforms },
      hostPlatform,
    );
  });
  if (roleEntries.length === 0) {
    throw new DevStandRunnerRefusal(
      'dev-stand-no-roles-for-platform',
      `DEV stand "${app.id}" declares no roles for platform "${hostPlatform}"`,
    );
  }
  const deploymentEnvironment = app.dev?.deploymentEnvironment ?? 'development';
  const identity = devStandIdentityForApp(app.id, deploymentEnvironment);
  const platformApp: AppDeclaration = {
    ...app,
    roles: Object.fromEntries(roleEntries),
  };
  const issuedPorts = await resolveAppDevelopmentPorts({
    app: platformApp,
    identity,
    projectRoot: input.projectRoot,
    stateRoot: input.stateRoot,
    policyDir: input.policyDir,
    persist: input.persistReservations,
  });

  const rootEnvStat = await statOrNull(path.join(input.projectRoot, '.env'));
  const standEnvFile = app.dev?.envFile ?? (rootEnvStat?.isFile() ? '.env' : undefined);
  const plainEnv = app.env?.plain ?? {};
  const addresses = await appStandAddresses({
    projectRoot: input.projectRoot,
    environment: deploymentEnvironment,
    ports: issuedPorts,
  });

  const roles: Parameters<typeof defineDevStand>[0]['roles'] = [];
  const database =
    app.migrate === undefined
      ? null
      : standDatabase(app.migrate, input.projectRoot, plainEnv);
  /* A role of the same name is the project's own way to do that work. */
  const databaseJob =
    database !== null && !roleEntries.some(([roleId]) => roleId === database.job.id)
      ? database.job
      : null;
  if (databaseJob !== null) roles.push(databaseJob);
  for (const [roleId, role] of roleEntries) {
    const devConfig =
      typeof role.dev === 'string' ? { command: role.dev } : (role.dev ?? {});
    const command = await resolveRoleDevCommand({
      projectRoot: input.projectRoot,
      roleId,
      role,
      declaredCommand: devConfig.command,
      reloads: devConfig.reload !== undefined,
    });
    const served = isStaticSite(role) ? undefined : role;
    const portVar = listeningPortEnvironmentName(role);
    const port = issuedPorts[roleId];
    if (devConfig.reload !== undefined && (portVar === undefined || served === undefined))
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `role "${roleId}" reloads and listens on no port of its own; dev.reload keeps the port of an API answering`,
      );
    const environment: Record<string, string> = {
      ...roleAddressEnvironment(roleId, addresses),
      ...(database?.environment ?? {}),
      ...plainEnv,
      ...(served?.env ?? {}),
      ...(devConfig.environment ?? {}),
      ...(port !== undefined && portVar !== undefined ? { [portVar]: String(port) } : {}),
    };
    let readiness: DevStandRole['readiness'];
    const healthSpec = isHttpRole(role)
      ? appHealthSpec(role.health)
      : isStaticSite(role)
        ? appHealthSpec('/')
        : undefined;
    const readinessHeaders = devConfig.readiness?.headers ?? healthSpec?.headers;
    if (devConfig.readiness?.url !== undefined) {
      readiness = {
        kind: 'http',
        url: devConfig.readiness.url,
        timeoutMs: devConfig.readiness.timeoutMs ?? 30_000,
        ...(readinessHeaders !== undefined ? { headers: { ...readinessHeaders } } : {}),
      };
    } else if (port !== undefined && healthSpec !== undefined) {
      const healthPath = devConfig.readiness?.path ?? healthSpec.path;
      readiness = {
        kind: 'http',
        url: `http://127.0.0.1:${port}${healthPath}`,
        timeoutMs: devConfig.readiness?.timeoutMs ?? 30_000,
        ...(readinessHeaders !== undefined ? { headers: { ...readinessHeaders } } : {}),
      };
    }
    const singleAppUnit =
      roleEntries.length === 1 && roleId === app.id ? `${app.id}-dev.service` : undefined;
    const darwinOnly = isDarwinOnlyDevStandRole({ platforms: devConfig.platforms });
    const memoryPause: DevStandRole['memoryPause'] =
      devConfig.memoryPause !== undefined
        ? devConfig.memoryPause
        : darwinOnly
          ? undefined
          : {
              mode: 'pausable',
              reason: `${app.id} ${roleId} local development role`,
            };
    const dependsOn = [
      ...(databaseJob !== null ? [databaseJob.id] : []),
      ...(devConfig.after ?? []),
    ];
    roles.push({
      id: roleId,
      ...(singleAppUnit !== undefined ? { unit: singleAppUnit } : {}),
      ...(devConfig.platforms !== undefined
        ? { platforms: [...devConfig.platforms] }
        : {}),
      ...(devConfig.profiles !== undefined ? { profiles: [...devConfig.profiles] } : {}),
      ...(devConfig.processType !== undefined
        ? { processType: devConfig.processType }
        : {}),
      ...(devConfig.processName !== undefined
        ? { processName: devConfig.processName }
        : {}),
      ...(devConfig.boot !== undefined ? { boot: devConfig.boot } : {}),
      cwd: role.dir,
      command,
      ...(devConfig.envFile !== undefined ? { envFile: devConfig.envFile } : {}),
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
      ...(devConfig.memoryMb !== undefined ? { memoryMb: devConfig.memoryMb } : {}),
      stopTimeoutMs: devConfig.stopTimeoutMs ?? served?.stopMs ?? 15_000,
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(memoryPause !== undefined ? { memoryPause } : {}),
      ...(readiness !== undefined ? { readiness } : {}),
      ...(devConfig.reload !== undefined && portVar !== undefined
        ? { reload: { ...devConfig.reload, portVariable: portVar } }
        : {}),
    });
  }

  const lifecycle = extractDevStandLifecycle(app.dev);
  const declaration = defineDevStand({
    id: app.id,
    ...(app.dev?.slice !== undefined ? { slice: app.dev.slice } : {}),
    ...(app.dev?.deploymentEnvironment !== undefined
      ? { deploymentEnvironment: app.dev.deploymentEnvironment }
      : {}),
    ...(standEnvFile !== undefined ? { envFile: standEnvFile } : {}),
    ...(lifecycle !== undefined ? lifecycle : {}),
    roles,
  });
  const listening = roleEntries.filter(([roleId]) => addresses[roleId] !== undefined);
  /* A person opens the site; an application without one is reached at its first role. */
  const page = (listening.find(
    ([, role]) => role.preset === 'nextApp' || isStaticSite(role),
  ) ?? listening[0])?.[0];
  const address = page === undefined ? undefined : addresses[page];
  return {
    declaration,
    identity,
    issuedPorts,
    page:
      page === undefined || address === undefined
        ? null
        : {
            roleId: page,
            address: address.public ?? address.local,
            local: address.local,
          },
  };
}
