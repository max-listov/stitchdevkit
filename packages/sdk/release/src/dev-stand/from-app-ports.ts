import { createServer } from 'node:net';
import path from 'node:path';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import type { AppRole } from '../app/app-schemas.ts';
import { liveAppTree } from '../app/app-tree.ts';
import { readOptionalAppPassportPlacements } from '../app/app-workspace.ts';
import type { AppDeclaration } from '../app/define-app.ts';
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
import { filterCanonicalPlacements } from '../release/passport-read.ts';
import { DevStandRunnerRefusal } from './contract.ts';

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

/** The environment variable a listening role reads its port from, or undefined for non-listening roles. */
export function listeningPortEnvironmentName(role: AppRole): string | undefined {
  return role.preset === 'bunApi' || role.preset === 'nextApp'
    ? role.portEnvironmentName
    : undefined;
}

function reservationVariableForRole(
  roleId: string,
  portEnvironmentName: string,
  sharedPortVarCount: number,
): string {
  return sharedPortVarCount === 1
    ? portEnvironmentName
    : `${roleId}:${portEnvironmentName}`;
}

async function resolveFixedDevelopmentPorts(input: {
  app: AppDeclaration;
  projectRoot: string;
}): Promise<Record<string, number>> {
  const passport = await readOptionalAppPassportPlacements(
    liveAppTree(input.projectRoot),
  );
  const passportPortsByTarget = new Map<string, Set<number>>();
  const canonicalPlacements = filterCanonicalPlacements(
    passport.placements.filter((placement) => placement.environment === 'development'),
  );
  for (const placement of canonicalPlacements) {
    if (placement.servedPort === null) {
      continue;
    }
    const ports = passportPortsByTarget.get(placement.target) ?? new Set<number>();
    ports.add(placement.servedPort);
    passportPortsByTarget.set(placement.target, ports);
  }

  const fixed: Record<string, number> = {};
  const ownersByPort = new Map<number, string>();
  for (const [roleId, role] of Object.entries(input.app.roles)) {
    if (listeningPortEnvironmentName(role) === undefined) continue;
    const declaredDevPort = typeof role.dev === 'object' ? role.dev.port : undefined;
    let port: number | undefined;
    if (declaredDevPort !== undefined) {
      port = declaredDevPort;
    } else {
      const passportPorts = [...(passportPortsByTarget.get(roleId) ?? [])].sort(
        (left, right) => left - right,
      );
      if (passportPorts.length > 1) {
        throw new DevStandRunnerRefusal(
          'dev-stand-declaration-invalid',
          `role "${roleId}" declares conflicting development ports in .passport.json (${passportPorts.join(', ')})`,
        );
      }
      port = passportPorts[0];
    }
    if (port === undefined) continue;
    const clash = ownersByPort.get(port);
    if (clash !== undefined) {
      throw new DevStandRunnerRefusal(
        'dev-stand-declaration-invalid',
        `roles "${clash}" and "${roleId}" both claim fixed development port ${port}`,
      );
    }
    ownersByPort.set(port, roleId);
    fixed[roleId] = port;
  }
  return fixed;
}

async function reserveDevelopmentPorts(input: {
  identity: ReleaseObservationIdentity;
  roles: ReadonlyArray<{ roleId: string; variable: string }>;
  excludedPorts: ReadonlySet<number>;
  stateRoot: string;
  policyDir: string;
  persist: boolean;
}): Promise<Record<string, number>> {
  if (input.roles.length === 0) return {};
  const range = await readOptionalNodePortRange(input.policyDir);
  const decideAll = async (
    baseProbe: ((port: number) => Promise<'free' | 'occupied'>) | undefined,
  ) => {
    const probe =
      input.excludedPorts.size > 0
        ? async (candidate: number): Promise<'free' | 'occupied'> => {
            if (input.excludedPorts.has(candidate)) return 'occupied';
            return baseProbe !== undefined ? await baseProbe(candidate) : 'free';
          }
        : baseProbe;
    let registry = await readDeploymentReservations(input.stateRoot, range);
    const initialRegistry = registry;
    const ports: Record<string, number> = {};
    for (const { roleId, variable } of input.roles) {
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

/**
 * Resolves development ports for every listening role of a `defineApp` stand: explicit
 * `role.dev.port` takes precedence over `.passport.json` development placements, and roles without
 * a fixed port receive node-reserved ports under their declared `portEnvironmentName`.
 */
export async function resolveAppDevelopmentPorts(input: {
  app: AppDeclaration;
  identity: ReleaseObservationIdentity;
  projectRoot: string;
  stateRoot: string;
  policyDir: string;
  persist: boolean;
}): Promise<Record<string, number>> {
  const roleEntries = Object.entries(input.app.roles);
  const portVarCounts = new Map<string, number>();
  for (const [, role] of roleEntries) {
    const portVar = listeningPortEnvironmentName(role);
    if (portVar !== undefined) {
      portVarCounts.set(portVar, (portVarCounts.get(portVar) ?? 0) + 1);
    }
  }
  const fixedPorts = await resolveFixedDevelopmentPorts({
    app: input.app,
    projectRoot: input.projectRoot,
  });
  const dynamicRoles = roleEntries.flatMap(([roleId, role]) => {
    const portVar = listeningPortEnvironmentName(role);
    if (portVar === undefined || fixedPorts[roleId] !== undefined) return [];
    return [
      {
        roleId,
        variable: reservationVariableForRole(
          roleId,
          portVar,
          portVarCounts.get(portVar) ?? 1,
        ),
      },
    ];
  });
  const reservedPorts = await reserveDevelopmentPorts({
    identity: input.identity,
    roles: dynamicRoles,
    excludedPorts: new Set(Object.values(fixedPorts)),
    stateRoot: input.stateRoot,
    policyDir: input.policyDir,
    persist: input.persist,
  });
  return { ...fixedPorts, ...reservedPorts };
}
