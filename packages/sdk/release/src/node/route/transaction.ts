import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import { applyDeploymentRoute } from './apply.ts';
import type { NginxFragmentDriver } from './driver.ts';
import type { ForeignConfigFingerprint } from './fingerprint.ts';
import type {
  DeploymentRouteOutcome,
  DeploymentRoutePlan,
  NodeRouteOwnership,
} from './plan.ts';
import type { CertificateReader } from './route-tls.ts';

type Lock = <T>(action: () => Promise<T>) => Promise<T>;
/**
 * Activate first, route second; unwind in the opposite order.
 *
 * The window this closes is the one an operator sees from outside: a route
 * pointing at the new revision while the process is still the old one. So the
 * fragment goes in only once activation succeeded, and if anything after that
 * fails, the config is restored before the process is, in one transaction.
 */
export async function withDeploymentRoute<T>(input: {
  identity: ReleaseObservationIdentity;
  plan: DeploymentRoutePlan;
  ownership: NodeRouteOwnership;
  driver: NginxFragmentDriver;
  expectedForeign?: ForeignConfigFingerprint | null;
  stateRoot?: string;
  lock?: Lock;
  certificates?: CertificateReader;
  now?: () => Date;
  activate: () => Promise<T>;
  rollback: () => Promise<void>;
}): Promise<{ activation: T; route: DeploymentRouteOutcome }> {
  const activation = await input.activate();
  let route: DeploymentRouteOutcome;
  try {
    route = await applyDeploymentRoute({
      identity: input.identity,
      plan: input.plan,
      ownership: input.ownership,
      driver: input.driver,
      ...(input.expectedForeign ? { expectedForeign: input.expectedForeign } : {}),
      ...(input.stateRoot ? { stateRoot: input.stateRoot } : {}),
      ...(input.lock ? { lock: input.lock } : {}),
      ...(input.certificates ? { certificates: input.certificates } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  } catch (error) {
    await input.rollback();
    throw error;
  }
  if (route.status === 'refused') {
    await input.rollback();
    throw new Error(`deployment-route-refused: ${route.reason}: ${route.detail}`);
  }
  return { activation, route };
}

/** What an operator reads when a route was refused. */
export function describeDeploymentRouteOutcome(outcome: DeploymentRouteOutcome): string {
  if (outcome.status === 'no-route') {
    return 'no route: this deployment declares none, which is a complete state, not a missing one';
  }
  if (outcome.status === 'installed') {
    return `route installed: ${outcome.fragment.domains.join(' ')} → ${outcome.fragment.upstream} (${outcome.fragment.exposure})`;
  }
  return `${outcome.reason}: ${outcome.detail}${
    outcome.changed.length > 0 ? `\n  ${outcome.changed.join('\n  ')}` : ''
  }`;
}
