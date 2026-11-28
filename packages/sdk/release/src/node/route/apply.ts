import { admitRoute } from './apply-admission.ts';
import {
  type AdmittedRoute,
  type ApplyDeploymentRouteInput,
  isRefusal,
  type RouteRefusal,
  refusal,
} from './apply-input.ts';
import { installUnderLock } from './apply-install.ts';
import { deploymentRouteGroupId, routeProxyUpstream } from './domain-policy.ts';
import { deploymentRouteLock } from './driver.ts';
import type { DeploymentRouteOutcome } from './plan.ts';
import {
  deploymentRouteFragmentFile,
  renderDeploymentRouteFragment,
  verifyDeploymentRouteFragment,
} from './render.ts';

/** Render the fragment and prove it says what the declarations say, before anything is written. */
function renderVerifiedFragment(
  input: ApplyDeploymentRouteInput,
  admitted: AdmittedRoute,
): ReturnType<typeof renderDeploymentRouteFragment> | RouteRefusal {
  const { role, binding, exposure } = admitted.plan;
  const { domainPolicy } = admitted;
  const rendered = renderDeploymentRouteFragment({
    identity: input.identity,
    role,
    binding,
    exposure,
    bindAddress: admitted.bindAddress,
    ...(domainPolicy ? { domainPolicy } : {}),
    ...(input.companions ? { companions: input.companions } : {}),
    ...(input.ownership.logging ? { loggingOwnership: input.ownership.logging } : {}),
  });
  const verdict = verifyDeploymentRouteFragment(rendered.contents, {
    domains: binding.domains,
    listeners: binding.listeners,
    upstream: rendered.upstream,
    upstreams: [
      routeProxyUpstream(binding, domainPolicy?.proxyPolicies[role.id]),
      ...(input.companions ?? []).map((one) =>
        routeProxyUpstream(one.binding, domainPolicy?.proxyPolicies[one.role.id]),
      ),
    ],
    httpRedirect: domainPolicy?.redirectHttpToHttps ?? false,
  });
  if (!verdict.ok) return refusal('fragment-unverifiable', verdict.reasons.join('; '));
  return rendered;
}

/**
 * Install one deployment's fragment: render, verify, fence, install, test, reload.
 *
 * The lock is taken at node level on purpose. The release lock is held per
 * runtime root, and a reload is global — two deployments with different roots would
 * otherwise reload in parallel and each would be applying the other's half-written
 * tree.
 */
export async function applyDeploymentRoute(
  input: ApplyDeploymentRouteInput,
): Promise<DeploymentRouteOutcome> {
  if (input.plan.kind === 'no-route') return { status: 'no-route' };
  const admitted = await admitRoute(input, input.plan);
  if (isRefusal(admitted)) return admitted;
  const rendered = renderVerifiedFragment(input, admitted);
  if (isRefusal(rendered)) return rendered;
  const { role, binding } = admitted.plan;
  const groupId =
    input.companions === undefined ? role.id : deploymentRouteGroupId(binding.domains);
  const file = deploymentRouteFragmentFile(admitted.includeRoot, input.identity, groupId);
  const lock = deploymentRouteLock(input.stateRoot, input.lock);
  if (!lock)
    return refusal(
      'node-lock-unavailable',
      'A reload is global, so it runs under a node-level lock. Supply the node state root or an explicit lock.',
    );
  const expectedForeign = input.expectedForeign;
  if (!expectedForeign)
    return refusal(
      'foreign-checkpoint-missing',
      'Fencing needs the fingerprint taken when this release decided to proceed; without it there is nothing to compare against.',
    );
  return await lock(() =>
    installUnderLock({ input, admitted, rendered, file, expectedForeign }),
  );
}
