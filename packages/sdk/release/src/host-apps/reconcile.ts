import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import {
  type ActiveRuntimeManifestInventoryReadResult,
  createActiveRuntimeManifestInventoryReader,
} from '../read-only/active-runtime-manifest-inventory.ts';
import { DEFAULT_SYSTEMD_STOP_TIMEOUT_MS } from '../supervisor/systemd-boot-binding.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import { readHostAppsCatalog } from './catalog.ts';
import type { HostAppsCatalog } from './contract.ts';
import {
  type HostAppsReconcileReceipt,
  HostAppsReconcileReceiptSchema,
  type HostAppsReconcileTrafficSwitch,
} from './contract-events.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import {
  isTargetOperatorStopped,
  type OperatorStoppedEntry,
  readOperatorStoppedTargets,
} from './operator-stopped.ts';
import { type createHostAppsReadiness, DEFAULT_MAX_STATE_AGE_MS } from './readiness.ts';
import { catalogDigest, selector, stateOf } from './row-projection.ts';

type ReconcileTarget = HostAppsReconcileReceipt['targets'][number];
type ReconcileDeployment = HostAppsCatalog['deployments'][number];
type ActiveDeployment = Extract<
  ActiveRuntimeManifestInventoryReadResult,
  { status: 'ok' }
>['deployments'][number];

/** What the receipt says of a deployment whose runtime inventory could not be read as proven. */
const INVENTORY_REFUSAL_STATUS: Record<
  Exclude<ActiveRuntimeManifestInventoryReadResult['status'], 'ok'>,
  ReconcileTarget['status']
> = {
  'corrupt-registry': 'runtime-registry-corrupt',
  'registry-changed': 'runtime-registry-changed',
  'missing-artifact': 'runtime-artifact-missing',
  'invalid-artifact': 'runtime-artifact-invalid',
  'digest-mismatch': 'runtime-artifact-digest-mismatch',
  oversized: 'runtime-inventory-oversized',
};

/** Outcomes that leave the application serving or deliberately not ours to start. */
const SETTLED_STATUSES: readonly ReconcileTarget['status'][] = [
  'already-running',
  'started',
  'operator-stopped',
  'retired',
  'not-boot-owned',
];

const RECEIPT_DIRECTORY_MODE = 0o750;
const RECEIPT_FILE_MODE = 0o640;

interface ReconcileDependencies {
  driver: HostAppsDriver;
  now: () => Date;
  waitForReadiness: ReturnType<typeof createHostAppsReadiness>['waitForReadiness'];
  operatorStopped: ReadonlyMap<string, OperatorStoppedEntry>;
}

function everyTarget(
  deployment: ReconcileDeployment,
  status: ReconcileTarget['status'],
): ReconcileTarget[] {
  return deployment.targets.map((target) => ({
    identity: { ...deployment.identity, targetId: target.id },
    status,
  }));
}

/** Proves the unit's boot binding, starts it when it is not running and waits for readiness. */
async function reconcileBootTarget(
  { driver, now, waitForReadiness, operatorStopped }: ReconcileDependencies,
  deployment: ReconcileDeployment,
  active: ActiveDeployment,
  target: ActiveDeployment['manifest']['targets'][number],
): Promise<ReconcileTarget> {
  const identity = { ...deployment.identity, targetId: target.id };
  if (target.kind !== 'systemd' || target.lifecycle !== 'continuous') {
    return { identity, status: 'not-boot-owned' };
  }
  if (isTargetOperatorStopped(operatorStopped, identity, active.manifest.releaseSha)) {
    return { identity, status: 'operator-stopped' };
  }
  const boot = target.operator?.boot;
  if (!boot) return { identity, status: 'migration-required' };
  try {
    const observed = await driver.observe(target.unit);
    const alreadyRunning = stateOf(observed) === 'running';
    const releaseRoot = path.join(
      deployment.runtimeRoot,
      'releases',
      active.manifest.releaseSha,
    );
    const proven = await driver.proveBoot({
      unit: target.unit,
      unitFragmentSha256: boot.unitFragmentSha256,
      executable: boot.launcher ?? path.join(releaseRoot, boot.executable),
      ...(boot.launcherSha256 ? { launcherSha256: boot.launcherSha256 } : {}),
      cwd: path.join(releaseRoot, boot.cwd),
      environmentFile: path.join(deployment.runtimeRoot, 'state', boot.environmentFile),
      projectEnvironmentFile: boot.projectEnvironmentFile,
      memoryLimitBytes: target.resourceBudget.memoryMb * 1_048_576,
      cpuPercent: target.resourceBudget.cpuPercent,
      stopTimeoutMs: boot.stopTimeoutMs ?? DEFAULT_SYSTEMD_STOP_TIMEOUT_MS,
      policy: boot.policy,
      logLifecycle: boot.logLifecycle,
    });
    if (!proven) return { identity, status: 'binding-mismatch' };
    /* Marked before the process is touched, so a fast publication counts. */
    const markedAt = now().toISOString();
    if (!alreadyRunning) {
      try {
        await driver.start(target.unit);
      } catch (error) {
        return { identity, status: 'start-failed', cause: describeFailure(error) };
      }
    }
    const passport = active.manifest.managedApplicationRuntime;
    const applicationState =
      passport && passport.declaration.runtime.targetId === identity.targetId
        ? {
            runtimeRoot: deployment.runtimeRoot,
            passport,
            /* Only a unit we just started owes a fresh publication. */
            requireFreshState: !alreadyRunning,
            markedAt,
            /*
             * A unit already running owes nothing fresh, so without a
             * bound its state read as ready forever. Age is the bound.
             */
            ...(alreadyRunning ? { maxStateAgeMs: DEFAULT_MAX_STATE_AGE_MS } : {}),
          }
        : undefined;
    const { outcome, cause } = await waitForReadiness(boot.probe, {
      unit: target.unit,
      ...(applicationState ? { applicationState } : {}),
    });
    if (outcome !== 'ready') {
      return {
        identity,
        status: outcome,
        ...(cause === undefined ? {} : { cause: describeFailure(cause) }),
      };
    }
    return { identity, status: alreadyRunning ? 'already-running' : 'started' };
  } catch (error) {
    return { identity, status: 'failed', cause: describeFailure(error) };
  }
}

/** One receipt row per target of the deployment, from its proven active manifest. */
async function reconcileDeployment(
  dependencies: ReconcileDependencies,
  deployment: ReconcileDeployment,
): Promise<ReconcileTarget[]> {
  const inventory = await createActiveRuntimeManifestInventoryReader({
    runtimeRoot: deployment.runtimeRoot,
  })();
  if (inventory.status !== 'ok') {
    return everyTarget(deployment, INVENTORY_REFUSAL_STATUS[inventory.status]);
  }
  const deploymentKey = canonicalJson(deployment.identity);
  if (
    inventory.transitions.some((entry) => canonicalJson(entry.identity) === deploymentKey)
  ) {
    return everyTarget(deployment, 'retired');
  }
  const active = inventory.deployments.find(
    (entry) => canonicalJson(entry.manifest.identity) === deploymentKey,
  );
  if (!active) return everyTarget(deployment, 'active-manifest-missing');
  const targets: ReconcileTarget[] = [];
  for (const target of active.manifest.targets) {
    targets.push(await reconcileBootTarget(dependencies, deployment, active, target));
  }
  return targets;
}

/** Writes the receipt atomically and syncs its directory, so a boot-time reader never sees half of it. */
async function persistReceipt(
  receiptFile: string,
  receipt: HostAppsReconcileReceipt,
): Promise<void> {
  const receiptDirectory = path.dirname(receiptFile);
  await mkdirExactMode(receiptDirectory, {
    mode: RECEIPT_DIRECTORY_MODE,
    recursive: true,
  });
  await writeFileAtomic(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, {
    mode: RECEIPT_FILE_MODE,
    durability: 'directory',
  });
}

/** Starts every boot-owned unit the catalog names and records what each one became. */
export function createHostAppsReconciler(config: {
  catalogFile: string;
  receiptFile: string;
  driver: HostAppsDriver;
  now: () => Date;
  syncFailureEventBindings: () => Promise<void>;
  waitForReadiness: ReconcileDependencies['waitForReadiness'];
  reconcileTrafficSwitch?: (input: {
    readonly catalog: HostAppsCatalog;
    readonly targets: readonly ReconcileTarget[];
  }) => Promise<HostAppsReconcileTrafficSwitch>;
}) {
  const {
    catalogFile,
    receiptFile,
    syncFailureEventBindings,
    reconcileTrafficSwitch,
    ...baseDeps
  } = config;

  return async function reconcile(): Promise<HostAppsReconcileReceipt> {
    await syncFailureEventBindings();
    const catalog = await readHostAppsCatalog(catalogFile);
    const initialCatalogDigest = catalogDigest(catalog);
    const operatorStopped = await readOperatorStoppedTargets(path.dirname(catalogFile));
    const dependencies: ReconcileDependencies = { ...baseDeps, operatorStopped };
    const targets: ReconcileTarget[] = [];
    for (const deployment of catalog.deployments) {
      targets.push(...(await reconcileDeployment(dependencies, deployment)));
    }
    targets.sort((left, right) =>
      selector(left.identity).localeCompare(selector(right.identity)),
    );
    const trafficSwitch = reconcileTrafficSwitch
      ? await reconcileTrafficSwitch({ catalog, targets })
      : undefined;
    const trafficSwitchHealthy =
      trafficSwitch === undefined ||
      trafficSwitch.status === 'undeclared' ||
      trafficSwitch.status === 'ok';
    const finalCatalog = await readHostAppsCatalog(catalogFile);
    const catalogChanged = catalogDigest(finalCatalog) !== initialCatalogDigest;
    const receipt = HostAppsReconcileReceiptSchema.parse({
      schema: 'host-apps-reconcile-receipt/v1',
      at: dependencies.now().toISOString(),
      catalogRevision: catalog.revision,
      revisionSha256: catalogDigest(catalog),
      outcome:
        !catalogChanged &&
        targets.every((entry) => SETTLED_STATUSES.includes(entry.status)) &&
        trafficSwitchHealthy
          ? 'ok'
          : 'degraded',
      targets,
      ...(trafficSwitch !== undefined ? { trafficSwitch } : {}),
    });
    await persistReceipt(receiptFile, receipt);
    return receipt;
  };
}
