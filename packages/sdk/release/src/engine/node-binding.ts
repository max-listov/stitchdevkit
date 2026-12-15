import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import {
  barePortEnvironmentName,
  isScopedPortVariableKey,
} from '../contract/port-variable.ts';
import type { ReleaseProject } from '../contract/project.ts';
import {
  describeDeploymentDatabase,
  issueDeploymentDatabase,
} from '../deployment/database.ts';
import type { DeploymentDatabaseOutcome } from '../deployment/database-contract.ts';
import { assertPlacedSitesReadPorts } from '../deployment/placement.ts';
import { bindDeploymentPlacement } from '../deployment/placement-binding.ts';
import {
  type DeploymentPortRequests,
  deploymentPortRequests,
} from '../deployment/port-adoption.ts';
import type {
  DeploymentReservation,
  PortRange,
} from '../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import { releaseUndeclaredReservations } from '../deployment/reservation-release.ts';
import { readAssignedDeploymentRoot } from '../deployment/roots.ts';
import { standbyRoleKey } from '../deployment/standby-reservation.ts';
import { readNodeRouteRegistry } from '../node/route/registry.ts';
import { computeReleaseIdentity, type ReleaseIdentity } from '../release/identity.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';

/**
 * Where the node stops being a place a release happens to land and starts
 * owning what the release is given.
 *
 * The registries for roots and ports existed before this and were reachable
 * only from tests, which meant every claim about node ownership was a claim
 * about a library rather than about a release. This is the single point on the
 * canonical path where they are consulted, so "the node owns the runtime root"
 * is either true here or true nowhere.
 */
interface NodeBinding {
  identity: ReleaseObservationIdentity | null;
  runtimeRoot: string;
  origin: 'declared' | 'issued';
  /**
   * One per name the deployment declared, in declaration order.
   *
   * A list rather than a single reservation, because listening is a property of
   * a role and an application has several: two HTTP roles hold two ports on one
   * deployment, and a role with no listener holds none.
   */
  reservations: readonly DeploymentReservation[];
  /**
   * The standby reservation beside each of them, when the deployment is released through the
   * node's traffic switch: each a reservation of its own under the port's standby key
   * (`deployment/standby-reservation.ts`).
   */
  standby: readonly DeploymentReservation[];
  /**
   * Values for the database names this deployment declared, when the node
   * issued it one of its own.
   *
   * Empty for a persistent deployment, which keeps the database it was pointed
   * at — and empty for a project that declares no database name, which is what
   * every project meant before this existed.
   */
  database: Readonly<Record<string, string>>;
  releaseIdentity: ReleaseIdentity | null;
}

/**
 * A node state root is what makes issuing possible.
 *
 * Without one there is no registry to file ownership in, so a project must
 * bring its own root and gets exactly today's behaviour. With one, a declared
 * root is *imported* rather than replaced — the point was never to move live
 * placements, only to stop two deployments from silently sharing a root.
 */
export async function resolveNodeBinding(input: {
  project: ReleaseProject;
  /** Placements from the fetched, verified exact commit; read before assigning anything. */
  placements: readonly DeclaredPlacement[];
  sha: string;
  nodeStateRoot?: string | undefined;
  /** Where this node puts deployments it issues roots for; absent means the default. */
  nodeRuntimeBase?: string | undefined;
  /** The range this node issues ports from; absent means its registry's. */
  nodePortRange?: PortRange | undefined;
  approvedPlacement?: { runtimeRoot: string; ports: DeploymentPortRequests };
  buildInputFingerprints?: Readonly<Record<string, string>> | undefined;
  now?: () => Date;
}): Promise<NodeBinding> {
  const identity = resolveReleaseObservationIdentity(input.project);
  const declaredRoot = input.project.runtimeRoot;
  const releaseIdentity = input.buildInputFingerprints
    ? computeReleaseIdentity({
        sha: input.sha,
        buildInputFingerprints: input.buildInputFingerprints,
      })
    : null;
  if (!input.nodeStateRoot) {
    if (!declaredRoot) {
      throw new Error(
        'node-binding-unavailable: a project without runtimeRoot needs a node state root to be issued one',
      );
    }
    const scopedPorts = (input.project.environmentNames?.ports ?? []).filter(
      isScopedPortVariableKey,
    );
    if (scopedPorts.length > 0) {
      throw new Error(
        `node-binding-shared-port-requires-node-state: roles share a port variable (${scopedPorts.join(', ')}), which requires a node state root (host-apps-profile.json or --node-state-root) to bind distinct per-role ports, or distinct portEnvironmentName values per role`,
      );
    }
    return {
      identity,
      runtimeRoot: path.resolve(declaredRoot),
      origin: 'declared',
      reservations: [],
      standby: [],
      database: {},
      releaseIdentity,
    };
  }
  if (!identity) {
    throw new Error(
      'node-binding-requires-deployment: declare project.deployment as { deploymentId, environment } before a node can own anything on its behalf',
    );
  }
  /* Every placed site reaches a role the node issues a port to, refused before anything is filed. */
  assertPlacedSitesReadPorts({
    project: input.project,
    placements: input.placements,
    environment: identity.environment,
  });
  /* A product already served adopts its port on the first release; see `port-adoption`. */
  // tolerates: traffic-switch policy is optional on nodes without a traffic switch; absent/unreadable falls back to null.
  const switchPolicy = await readTrafficSwitchNodePolicy(
    trafficSwitchNodeLayout().policyFile,
  ).catch(() => null);
  const ports = deploymentPortRequests({
    project: input.project,
    placements: input.placements,
    identity,
    routes: (await readNodeRouteRegistry(input.nodeStateRoot)).routes,
    switchListen: switchPolicy?.listen ?? null,
  });
  const declaredProfile = input.project.deployment?.profile;
  const placesStandby =
    (await input.project.processSupervisor.placesStandbyPorts?.(input.project)) === true;
  const { assignment, reservations, standby } = await bindDeploymentPlacement({
    stateRoot: input.nodeStateRoot,
    identity,
    declaredRoot,
    issuedBase: input.nodeRuntimeBase,
    ...(input.nodePortRange ? { range: input.nodePortRange } : {}),
    ports,
    approved: input.approvedPlacement,
    profile: declaredProfile,
    ttlMs: input.project.deployment?.ttlMs,
    standby: placesStandby,
    now: input.now,
  });
  /*
   * A name the deployment stopped declaring stops holding a port, and so does the standby port of
   * a deployment no longer released through the switch.
   */
  await releaseUndeclaredReservations({
    stateRoot: input.nodeStateRoot,
    identity,
    declared: [
      ...(input.project.environmentNames?.ports ?? []),
      ...standby.map((entry) => entry.variable),
    ],
    ...(input.now ? { now: input.now } : {}),
  });
  /*
   * A database of its own, for a deployment that is not meant to outlive the
   * run. The node decides whether; the consumer decides how, because only the
   * consumer knows its engine. A persistent deployment keeps the database it
   * was pointed at — taking that away would be this mechanism doing the damage
   * it exists to prevent.
   */
  const database =
    declaredProfile === 'preview'
      ? await issueDeploymentDatabase({
          stateRoot: input.nodeStateRoot,
          identity,
          environmentNames: input.project.environmentNames?.database ?? [],
          ...(input.project.database?.ephemeral
            ? { provision: input.project.database.ephemeral.provision }
            : {}),
          ...(input.now ? { now: input.now } : {}),
        })
      : notDeclaredDatabase();
  if (database.status === 'refused') {
    throw new Error(
      `node-binding-database-refused: ${describeDeploymentDatabase(database)}`,
    );
  }
  return {
    identity,
    runtimeRoot: assignment.runtimeRoot,
    origin: assignment.origin,
    reservations,
    standby,
    database: database.status === 'issued' ? database.environment : {},
    releaseIdentity,
  };
}

/** A persistent deployment keeps the database it was pointed at, and says so. */
function notDeclaredDatabase(): DeploymentDatabaseOutcome {
  return { status: 'not-declared' };
}

/** The values the node supplies into the names the repository declared. */
export function nodeBindingEnvironment(binding: NodeBinding): Record<string, string> {
  return Object.fromEntries(
    binding.reservations.map((reservation) => [
      reservation.variable,
      String(reservation.port),
    ]),
  );
}

/** The standby ports the node issued beside them, by the name of the port each stands in for. */
export function nodeBindingStandbyPorts(binding: NodeBinding): Record<string, string> {
  return Object.fromEntries(
    binding.standby.flatMap((reservation) => {
      const role = standbyRoleKey(reservation.variable);
      return role === null ? [] : [[role, String(reservation.port)]];
    }),
  );
}

/** Read an existing root without issuing ownership; absence is meaningful on a fresh node. */
export async function readExistingReleaseRuntimeProject(
  project: ReleaseProject,
  nodeStateRoot: string | undefined,
): Promise<ReleaseProject | null> {
  if (project.runtimeRoot) return project;
  const identity = resolveReleaseObservationIdentity(project);
  if (!nodeStateRoot || !identity) return null;
  const runtimeRoot = await readAssignedDeploymentRoot(nodeStateRoot, identity);
  return runtimeRoot ? { ...project, runtimeRoot } : null;
}

/** Fresh verification requires an existing issued root and never creates ownership. */
export async function resolveExistingReleaseRuntimeProject(
  project: ReleaseProject,
  nodeStateRoot: string | undefined,
): Promise<ReleaseProject> {
  if (
    !project.runtimeRoot &&
    (!nodeStateRoot || !resolveReleaseObservationIdentity(project))
  )
    throw new Error(
      'node-binding-unavailable: verification requires an existing owned runtime root',
    );
  const existing = await readExistingReleaseRuntimeProject(project, nodeStateRoot);
  if (!existing)
    throw new Error(
      'node-binding-unavailable: no runtime root assigned to this deployment',
    );
  return existing;
}

/**
 * The ports this node already issued the deployment, read from the registry and never issued.
 *
 * A release admitted through `admitRelease` carries them on its options; a verification of the
 * serving release is not admitted and must still render the deployment's units, manifest and
 * environment with them, or it compares a portless rendering against what activation sealed.
 * Only names the project reads are returned, exactly as admission binds them.
 */
export async function readIssuedNodePorts(
  project: ReleaseProject,
  nodeStateRoot: string | undefined,
): Promise<Record<string, string> | undefined> {
  const identity = resolveReleaseObservationIdentity(project);
  if (!nodeStateRoot || !identity) return undefined;
  const declaredPorts = project.environmentNames?.ports ?? [];
  const scopedBareVariables = new Set(
    declaredPorts.filter(isScopedPortVariableKey).map(barePortEnvironmentName),
  );
  const names = new Set([
    ...declaredPorts,
    ...project.processes
      .flatMap((process) => process.portEnv)
      .filter((name) => !scopedBareVariables.has(name)),
  ]);
  const key = canonicalJson(identity);
  const issued = (await readDeploymentReservations(nodeStateRoot)).reservations.filter(
    (reservation) =>
      canonicalJson(reservation.identity) === key && names.has(reservation.variable),
  );
  return issued.length === 0
    ? undefined
    : Object.fromEntries(issued.map((entry) => [entry.variable, String(entry.port)]));
}
