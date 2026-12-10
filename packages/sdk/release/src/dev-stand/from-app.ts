import { createServer } from 'node:net';
import path from 'node:path';
import { readTextOrNull, statOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  type AppDeclaration,
  AppDeclarationSchema,
  type AppRole,
  appHealthSpec,
} from '../app/define-app.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  DEFAULT_RESERVATION_RANGE,
  type PortRange,
} from '../deployment/reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from '../deployment/reservation-registry.ts';
import { decideDeploymentPort } from '../deployment/reservations.ts';
import {
  NODE_PROFILE_FILE,
  NodeProfileSchema,
} from '../node/policy/node-profile-contract.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import {
  type DevStandCommand,
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
  defineDevStand,
  formatDevStandZodIssues,
} from './contract.ts';

const LISTENING_PRESETS = new Set<AppRole['preset']>(['bunApi', 'nextApp']);
const SHELL_METACHAR_RE = /[|&;<>`$()]/;

/** Whether an evaluated module export is a `defineApp(...)` declaration (`devkit-app/v1`). */
export function isAppDeclarationCandidate(candidate: unknown): boolean {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    Reflect.get(candidate, 'kind') === 'devkit-app/v1'
  );
}

/** The reservation identity a `defineApp` stand owns in the node's reservation registry. */
export function devStandIdentityForApp(appId: string): ReleaseObservationIdentity {
  return {
    schemaVersion: 1,
    projectId: appId,
    deploymentId: 'dev',
    environment: 'development',
  };
}

async function readOptionalNodePortRange(policyDir: string): Promise<PortRange> {
  const raw = await readTextOrNull(path.join(policyDir, NODE_PROFILE_FILE));
  if (raw === null) return DEFAULT_RESERVATION_RANGE;
  const parsed = NodeProfileSchema.safeParse(parseJsonOrNull(raw));
  return parsed.success && parsed.data.ports !== undefined
    ? parsed.data.ports
    : DEFAULT_RESERVATION_RANGE;
}

function probeLoopbackTcpPort(port: number): Promise<'free' | 'occupied'> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => {
      resolve('occupied');
    });
    server.once('listening', () => {
      server.close(() => resolve('free'));
    });
    server.listen(port, '127.0.0.1');
  });
}

function reservationVariableForRole(roleId: string, listeningCount: number): string {
  return listeningCount === 1 ? 'PORT' : `${roleId}:PORT`;
}

async function reserveDevelopmentPorts(input: {
  identity: ReleaseObservationIdentity;
  listeningRoleIds: readonly string[];
  stateRoot: string;
  policyDir: string;
  persist: boolean;
}): Promise<Record<string, number>> {
  if (input.listeningRoleIds.length === 0) return {};
  const range = await readOptionalNodePortRange(input.policyDir);
  const decideAll = async (
    probe: ((port: number) => Promise<'free' | 'occupied'>) | undefined,
  ) => {
    let registry = await readDeploymentReservations(input.stateRoot, range);
    const initialRegistry = registry;
    const ports: Record<string, number> = {};
    for (const roleId of input.listeningRoleIds) {
      const variable = reservationVariableForRole(roleId, input.listeningRoleIds.length);
      const decided = await decideDeploymentPort(
        {
          identity: input.identity,
          variable,
          profile: 'development',
          range,
          ...(probe !== undefined ? { probe } : {}),
        },
        registry,
      );
      if (decided.outcome.status !== 'reserved') {
        throw new DevStandRunnerRefusal(
          'dev-stand-command-failed',
          `cannot reserve development port for ${input.identity.projectId}/${roleId} (${variable}): ${decided.outcome.status}`,
        );
      }
      ports[roleId] = decided.outcome.reservation.port;
      registry = decided.registry;
    }
    return { ports, registry, changed: registry !== initialRegistry };
  };

  if (!input.persist) {
    return (await decideAll(undefined)).ports;
  }
  return await withNodeStateLock(
    { stateRoot: input.stateRoot, name: 'deployment-reservations' },
    async () => {
      const result = await decideAll(probeLoopbackTcpPort);
      if (result.changed) {
        await writeDeploymentReservationRegistryUnderLock(
          input.stateRoot,
          result.registry,
        );
      }
      return result.ports;
    },
  );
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
  if (role.entry !== undefined) {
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
}): Promise<DevStandCommand> {
  const { projectRoot, roleId, role, declaredCommand } = input;
  const scripts = await readRolePackageScripts(projectRoot, role.dir);
  if (declaredCommand !== undefined) {
    if (typeof declaredCommand !== 'string') {
      return { executable: declaredCommand.executable, args: [...declaredCommand.args] };
    }
    const trimmed = declaredCommand.trim();
    if (!/\s/.test(trimmed) && scripts[trimmed] !== undefined) {
      return { executable: 'bun', args: ['run', trimmed] };
    }
    return splitCommandLine(trimmed, roleId);
  }
  if (scripts.dev !== undefined) {
    return { executable: 'bun', args: ['run', 'dev'] };
  }
  if (role.preset === 'nextApp') {
    return { executable: 'bun', args: ['x', '--no-install', 'next', 'dev'] };
  }
  const sourceEntry = await defaultBunSourceEntry(projectRoot, role);
  return { executable: 'bun', args: ['--watch', sourceEntry] };
}

/**
 * Derive a full `DevStandDeclaration` directly from a `devkit.config.ts` (`defineApp`) export.
 *
 * Listening roles (`bunApi`, `nextApp`) receive node-reserved ports under `profile: 'development'`
 * and automatic loopback HTTP readiness checks built from the reserved port and each role's `health`.
 */
export async function devStandFromApp(input: {
  candidate: unknown;
  projectRoot: string;
  stateRoot: string;
  policyDir: string;
  persistReservations: boolean;
}): Promise<{
  declaration: DevStandDeclaration;
  identity: ReleaseObservationIdentity;
  issuedPorts: Record<string, number>;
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
  const roleEntries = Object.entries(app.roles);
  const listeningRoleIds = roleEntries
    .filter(([, role]) => LISTENING_PRESETS.has(role.preset))
    .map(([roleId]) => roleId);
  const identity = devStandIdentityForApp(app.id);
  const issuedPorts = await reserveDevelopmentPorts({
    identity,
    listeningRoleIds,
    stateRoot: input.stateRoot,
    policyDir: input.policyDir,
    persist: input.persistReservations,
  });

  const rootEnvStat = await statOrNull(path.join(input.projectRoot, '.env'));
  const standEnvFile = app.dev?.envFile ?? (rootEnvStat?.isFile() ? '.env' : undefined);
  const plainEnv = app.env?.plain ?? {};

  const roles: Parameters<typeof defineDevStand>[0]['roles'] = [];
  for (const [roleId, role] of roleEntries) {
    const devConfig =
      typeof role.dev === 'string' ? { command: role.dev } : (role.dev ?? {});
    const command = await resolveRoleDevCommand({
      projectRoot: input.projectRoot,
      roleId,
      role,
      declaredCommand: devConfig.command,
    });
    const port = issuedPorts[roleId];
    const environment: Record<string, string> = {
      ...plainEnv,
      ...(devConfig.environment ?? {}),
      ...(port !== undefined ? { PORT: String(port) } : {}),
    };
    let readiness: DevStandRole['readiness'];
    if (devConfig.readiness?.url !== undefined) {
      readiness = {
        kind: 'http',
        url: devConfig.readiness.url,
        timeoutMs: devConfig.readiness.timeoutMs ?? 30_000,
      };
    } else if (
      port !== undefined &&
      (role.preset === 'bunApi' || role.preset === 'nextApp')
    ) {
      const healthPath = devConfig.readiness?.path ?? appHealthSpec(role.health).path;
      readiness = {
        kind: 'http',
        url: `http://127.0.0.1:${port}${healthPath}`,
        timeoutMs: devConfig.readiness?.timeoutMs ?? 30_000,
      };
    }
    roles.push({
      id: roleId,
      cwd: role.dir,
      command,
      ...(devConfig.envFile !== undefined ? { envFile: devConfig.envFile } : {}),
      ...(Object.keys(environment).length > 0 ? { environment } : {}),
      ...(devConfig.memoryMb !== undefined ? { memoryMb: devConfig.memoryMb } : {}),
      stopTimeoutMs: devConfig.stopTimeoutMs ?? role.stopMs ?? 15_000,
      ...(devConfig.after !== undefined && devConfig.after.length > 0
        ? { dependsOn: [...devConfig.after] }
        : {}),
      memoryPause: devConfig.memoryPause ?? {
        mode: 'pausable',
        reason: `${app.id} ${roleId} local development role`,
      },
      ...(readiness !== undefined ? { readiness } : {}),
    });
  }

  const declaration = defineDevStand({
    id: app.id,
    ...(app.dev?.slice !== undefined ? { slice: app.dev.slice } : {}),
    ...(standEnvFile !== undefined ? { envFile: standEnvFile } : {}),
    roles,
  });
  return { declaration, identity, issuedPorts };
}
