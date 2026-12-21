import { sha256Hex } from '../../../src/canonical-json.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import type { TrafficSwitchServiceOwner } from './contract.ts';

/** Deployment triplet required to compute a node-unique switch service name. */
export type SwitchServiceIdentity = Pick<
  ReleaseObservationIdentity,
  'projectId' | 'deploymentId' | 'environment'
>;

function formatSwitchServiceName(parts: readonly string[], hashKey: string): string {
  const whole = parts
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '');
  return whole.length <= 63
    ? whole
    : `${whole.slice(0, 50)}-${sha256Hex(hashKey).slice(0, 12)}`;
}

/**
 * The switch's canonical name of a deployment route: `<projectId>-<deploymentId>-<environment>-<routeId>`,
 * unique across projects on the node in the characters the control contract accepts. A name longer
 * than the contract's 63 characters keeps its start and ends in a digest of the NUL-delimited parts
 * so distinct tuples never collide.
 */
export function switchServiceName(
  identity: SwitchServiceIdentity,
  routeId: string,
): string {
  const parts = [
    identity.projectId,
    identity.deploymentId,
    identity.environment,
    routeId,
  ];
  return formatSwitchServiceName(
    parts,
    parts.map((part) => part.toLowerCase()).join('\u0000'),
  );
}

/**
 * Pre-project-scoped service name (`<deploymentId>-<environment>-<routeId>`) retained solely to
 * recognize and atomically migrate existing node `devkit-switch` entries without dropping traffic.
 */
export function legacyUnscopedSwitchServiceName(
  identity: Pick<ReleaseObservationIdentity, 'deploymentId' | 'environment'>,
  routeId: string,
): string {
  const parts = [identity.deploymentId, identity.environment, routeId];
  const whole = parts
    .join('-')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '');
  return whole.length <= 63
    ? whole
    : `${whole.slice(0, 50)}-${sha256Hex(whole).slice(0, 12)}`;
}

/** Normalize a deployment identity to the wire owner object stored on switch services. */
export function switchOwnerOf(
  identity: SwitchServiceIdentity,
): TrafficSwitchServiceOwner {
  return {
    projectId: identity.projectId,
    deploymentId: identity.deploymentId,
    environment: identity.environment,
  };
}

/** Whether two switch service owners name the exact same deployment triplet. */
export function sameSwitchOwner(
  left: TrafficSwitchServiceOwner | null | undefined,
  right: TrafficSwitchServiceOwner | null | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.projectId === right.projectId &&
    left.deploymentId === right.deploymentId &&
    left.environment === right.environment
  );
}

/** Human-readable `projectId/deploymentId/environment` label for diagnostics. */
export function formatSwitchOwner(
  owner: TrafficSwitchServiceOwner | null | undefined,
): string {
  if (!owner) return 'unowned';
  return `${owner.projectId}/${owner.deploymentId}/${owner.environment}`;
}
