import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ActiveRuntimeManifestInventoryReadResult } from '../read-only/active-runtime-manifest-inventory.ts';
import type { HostAppRow, HostAppsSnapshot } from './contract.ts';
import { deploymentKey, unsupportedRow } from './row-projection.ts';
import type { ActiveDeployment, CatalogDeployment } from './snapshot-rows.ts';

/** The rows of deployments a snapshot pass cannot observe: unreadable, retiring or without a manifest. */

/** Where a snapshot pass collects what it read. */
interface RowSink {
  capturedAt: string;
  rows: HostAppRow[];
  errors: HostAppsSnapshot['errors'];
}

export const sameIdentity = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);

/** A row for each target of a deployment the node cannot read an active manifest for. */
export function unreadableRows(
  pass: RowSink,
  deployment: CatalogDeployment,
  inventory: Exclude<ActiveRuntimeManifestInventoryReadResult, { status: 'ok' }>,
): void {
  pass.errors.push({
    deployment: deploymentKey(deployment.identity),
    outcome: inventory.status,
  });
  for (const target of deployment.targets)
    pass.rows.push(
      unsupportedRow({
        deployment,
        target,
        releaseSha: '0'.repeat(40),
        state: 'observer-unknown',
        incident: inventory.status,
        capturedAt: pass.capturedAt,
        metricStatus: 'observer-failed',
        metricSource: 'none',
      }),
    );
}

/** The targets of a deployment whose active manifest is gone or whose retirement is under way. */
export function inactiveRows(
  pass: RowSink,
  deployment: CatalogDeployment,
  inventory: ActiveRuntimeManifestInventoryReadResult & { status: 'ok' },
  active: ActiveDeployment | undefined,
): boolean {
  const transition = inventory.transitions.find((entry) =>
    sameIdentity(entry.identity, deployment.identity),
  );
  if (transition) {
    const retiredTargets =
      deployment.releases.find((release) => release.releaseSha === transition.releaseSha)
        ?.targets ?? deployment.targets;
    for (const target of retiredTargets)
      pass.rows.push(
        unsupportedRow({
          deployment,
          target,
          releaseSha: transition.releaseSha,
          state: 'retired',
          incident: transition.state,
          capturedAt: pass.capturedAt,
          metricStatus: 'unavailable',
          metricSource: 'none',
        }),
      );
    return true;
  }
  if (active) return false;
  for (const target of deployment.targets)
    pass.rows.push(
      unsupportedRow({
        deployment,
        target,
        releaseSha: deployment.releases.at(-1)?.releaseSha ?? '0'.repeat(40),
        state: 'missing',
        incident: 'catalog-entry-has-no-active-manifest',
        capturedAt: pass.capturedAt,
        metricStatus: 'unavailable',
        metricSource: 'none',
      }),
    );
  pass.errors.push({
    deployment: deploymentKey(deployment.identity),
    outcome: 'observation-failed',
  });
  return true;
}
