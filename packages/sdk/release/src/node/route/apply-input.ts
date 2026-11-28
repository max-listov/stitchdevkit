import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import type { NodeRouteDomainPolicy } from './domain-policy.ts';
import type { NginxFragmentDriver, NodeRouteLock } from './driver.ts';
import type { ForeignConfigFingerprint } from './fingerprint.ts';
import type {
  DeploymentRouteOutcome,
  DeploymentRoutePlan,
  NodeRouteOwnership,
} from './plan.ts';
import type { CertificateReader, RouteCertificateStatus } from './route-tls.ts';
import type { DeploymentRouteCheckpoint, DeploymentRoutePredecessor } from './schema.ts';

export interface ApplyDeploymentRouteInput {
  identity: ReleaseObservationIdentity;
  plan: DeploymentRoutePlan;
  companions?: Array<Extract<DeploymentRoutePlan, { kind: 'route' }>>;
  /** Explicit cutover of one checked vhost no one declared; ordinary activation cannot retire it. */
  predecessor?: DeploymentRoutePredecessor;
  ownership: NodeRouteOwnership;
  driver: NginxFragmentDriver;
  /** The foreign tree as it was when this release decided to proceed. */
  expectedForeign?: ForeignConfigFingerprint | null;
  stateRoot?: string;
  lock?: NodeRouteLock;
  certificates?: CertificateReader;
  now?: () => Date;
  /** Persist the rollback checkpoint before the first file or registry mutation. */
  beforeInstall?: (checkpoint: DeploymentRouteCheckpoint) => Promise<void>;
}

export type RouteRefusal = Extract<DeploymentRouteOutcome, { status: 'refused' }>;
export type RoutePlanEntry = Extract<DeploymentRoutePlan, { kind: 'route' }>;

/** What the declarations and the certificate allowed, before anything is rendered. */
export interface AdmittedRoute {
  plan: RoutePlanEntry;
  domainPolicy: NodeRouteDomainPolicy | null;
  includeRoot: string;
  loggingRouteId: string;
  bindAddress: string;
  certificate: RouteCertificateStatus;
}

export function refusal(
  reason: RouteRefusal['reason'],
  detail: string,
  changed: string[] = [],
): RouteRefusal {
  return { status: 'refused', reason, detail, changed };
}

export function isRefusal<T extends object>(
  value: T | RouteRefusal,
): value is RouteRefusal {
  return 'status' in value && value.status === 'refused';
}
