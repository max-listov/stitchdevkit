import { canonicalJson } from '../../../src/index.ts';
import type {
  DeploymentProfile,
  ReleaseObservationIdentity,
} from '../contract/observation.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import type { DeploymentPortRequests } from './placement.ts';
import type { DeploymentReservation } from './reservation-contract.ts';
import {
  readDeploymentReservations,
  writeDeploymentReservationRegistryUnderLock,
} from './reservation-registry.ts';
import {
  decideDeploymentPort,
  decideDeploymentPortImport,
  decideInstallationPort,
} from './reservations.ts';
import {
  assignDeploymentRootUnderLock,
  describeDeploymentRootConflict,
} from './roots.ts';

/** Read, judge and bind the root and all requested ports before admitting the engine. */
export async function bindDeploymentPlacement(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  declaredRoot?: string | undefined;
  issuedBase?: string | undefined;
  ports: DeploymentPortRequests;
  approved?: { runtimeRoot: string; ports: DeploymentPortRequests } | undefined;
  profile?: DeploymentProfile | undefined;
  ttlMs?: number | undefined;
  now?: (() => Date) | undefined;
}) {
  const { stateRoot, ports, approved, identity } = input;
  const firstInstall = approved !== undefined;
  if (approved && canonicalJson(approved.ports) !== canonicalJson(ports))
    throw new Error('deployment-install-plan-changed: port declarations changed');
  const lock = { stateRoot, preserveExisting: firstInstall };
  return withNodeStateLock({ ...lock, name: 'deployment-roots' }, () =>
    withNodeStateLock({ ...lock, name: 'deployment-reservations' }, async () => {
      const before = await readDeploymentReservations(stateRoot);
      let registry = before;
      const reservations: DeploymentReservation[] = [];
      for (const [variable, port] of Object.entries(ports).sort(
        ([, left], [, right]) => Number(left === null) - Number(right === null),
      )) {
        const request = { identity, variable, ...(input.now ? { now: input.now } : {}) };
        const fixed = firstInstall ? decideInstallationPort : decideDeploymentPortImport;
        const decision =
          port === null
            ? await decideDeploymentPort(
                {
                  ...request,
                  ...(input.profile ? { profile: input.profile } : {}),
                  ...(input.ttlMs ? { ttlMs: input.ttlMs } : {}),
                },
                registry,
              )
            : fixed({ ...request, port }, registry);
        const { outcome } = decision;
        if (outcome.status === 'refused')
          throw new Error(
            `${firstInstall ? 'deployment-install-plan-changed' : 'node-binding-declared-port-unavailable'}: ${variable} is placed on ${port} by the passport, and this node cannot file it: ${outcome.detail}`,
          );
        if (outcome.status !== 'reserved' && outcome.status !== 'imported')
          throw new Error(
            `node-binding-port-unavailable: ${variable}: ${outcome.status}`,
          );
        registry = decision.registry;
        reservations.push(outcome.reservation);
      }
      const assignment = await assignDeploymentRootUnderLock({
        stateRoot,
        identity,
        declaredRoot: input.declaredRoot,
        ...(input.issuedBase ? { issuedBase: input.issuedBase } : {}),
        ...(approved ? { expectedRuntimeRoot: approved.runtimeRoot } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
      if (assignment.status !== 'assigned') {
        const detail = describeDeploymentRootConflict(assignment);
        throw new Error(
          firstInstall ? `deployment-install-plan-changed: ${detail}` : detail,
        );
      }
      if (registry !== before)
        await writeDeploymentReservationRegistryUnderLock(stateRoot, registry);
      const order = Object.keys(ports);
      reservations.sort(
        (left, right) => order.indexOf(left.variable) - order.indexOf(right.variable),
      );
      return { assignment, reservations };
    }),
  );
}
