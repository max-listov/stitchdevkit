import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalJson } from '../../../src/index.ts';
import { RELEASE_CURRENT_LINK } from '../contract/static-site-contract.ts';
import { getActiveReleaseSha } from '../engine/layout.ts';
import { readManagedApplicationRuntimeProjection } from '../managed-application/managed-application-runtime-preset.ts';
import {
  type ActiveRuntimeManifestInventoryReadResult,
  createActiveRuntimeManifestInventoryReader,
} from '../read-only/active-runtime-manifest-inventory.ts';
import { processBindingForTarget, readProcessBindings } from './binding-projection.ts';
import { readHostAppsCatalog } from './catalog.ts';
import {
  type HostAppRow,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import { readNodeIdentity } from './node-identity.ts';
import {
  EMPTY_HOST_APPS_OWNERSHIP,
  type HostAppsOwnership,
  readHostAppsOwnership,
} from './ownership.ts';
import { projectHostAppsPm2Binding } from './pm2/binding.ts';
import type { HostAppsPm2Observer } from './pm2/contract.ts';
import {
  normalizeHostAppsPm2Observation,
  unavailableHostAppsPm2Observation,
} from './pm2/observation.ts';
import { pm2ObservationFailure } from './pm2/observation-failure.ts';
import {
  type ReleasePresentationRead,
  readHostAppReleasePresentation,
  resolveFallbackPresentationReleaseSha,
  withHostAppPresentation,
} from './presentation.ts';
import {
  catalogRepositoryKeys,
  withHostAppProductRelease,
  withHostAppRepository,
} from './product-release.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import {
  catalogDigest,
  type createHostAppsCpuSampler,
  deploymentKey,
  selector,
  staticRow,
  unsupportedRow,
  uptimeMs,
} from './row-projection.ts';
import {
  batchSnapshotObservers,
  type HostAppsSnapshotObservers,
} from './snapshot-observers.ts';
import {
  type ActiveDeployment,
  type CatalogDeployment,
  type OperatorTarget,
  ownedUnitRow,
  pm2Row,
  systemdOperatorRow,
} from './snapshot-rows.ts';

/** What a snapshot reads and how: the catalog, the observers of the two supervisors and the clocks. */
interface HostAppsSnapshotReader {
  catalogFile: string;
  now: () => Date;
  driver: HostAppsDriver;
  pm2Observer: HostAppsPm2Observer | undefined;
  readUptimeSeconds: () => Promise<number>;
  cpu: ReturnType<typeof createHostAppsCpuSampler>;
  /** Certificate states the caller already read, projected into the snapshot. */
  certificates: HostAppsOwnership['certificates'] | undefined;
}

/** One pass over the catalog: the rows and errors it adds up to, and the observers it reads through. */
interface SnapshotPass extends HostAppsSnapshotObservers {
  capturedAt: string;
  options: HostAppsReadOptions;
  rows: HostAppRow[];
  presentations: Map<string, ReleasePresentationRead>;
  errors: HostAppsSnapshot['errors'];
  observedCpuSampleKeys: Set<string>;
}

interface DeploymentInventory {
  deployment: CatalogDeployment;
  inventory: ActiveRuntimeManifestInventoryReadResult;
  resolvedRuntimeRoot: string | null;
}

const sameIdentity = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);

const activeOf = (
  inventory: ActiveRuntimeManifestInventoryReadResult & { status: 'ok' },
  deployment: CatalogDeployment,
) =>
  inventory.deployments.find((entry) =>
    sameIdentity(entry.manifest.identity, deployment.identity),
  );

/** The units and process names every active manifest of the catalog asks to be observed. */
function declaredTargets(inventories: DeploymentInventory[]) {
  const systemdUnits = new Set<string>();
  const pm2Names = new Set<string>();
  for (const { deployment, inventory } of inventories) {
    if (inventory.status !== 'ok') continue;
    for (const target of activeOf(inventory, deployment)?.manifest.targets ?? []) {
      if (target.kind === 'systemd') systemdUnits.add(target.unit);
      if (target.kind === 'pm2') pm2Names.add(target.processName);
    }
    for (const owned of deployment.ownedSystemdTargets) systemdUnits.add(owned.unit);
  }
  return { systemdUnits, pm2Names };
}

/** A row for each target of a deployment the node cannot read an active manifest for. */
function unreadableRows(
  pass: SnapshotPass,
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
function inactiveRows(
  pass: SnapshotPass,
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

/**
 * The release a deployment's link names: its SHA, `null` when there is no link or the release it
 * names is not there, `undefined` when the link cannot be read or names something that is not a
 * release.
 */
async function servedRelease(runtimeRoot: string): Promise<string | null | undefined> {
  const currentLink = path.join(runtimeRoot, RELEASE_CURRENT_LINK);
  const releasesRoot = path.join(runtimeRoot, 'releases');
  try {
    const sha = await getActiveReleaseSha({ currentLink, releasesRoot });
    if (sha === null) return null;
    const directory = await realpath(currentLink);
    if (directory !== path.join(releasesRoot, sha)) return undefined;
    return (await stat(directory)).isDirectory() ? sha : undefined;
  } catch (error) {
    return isMissing(error) ? null : undefined;
  }
}

async function targetRows(
  reader: HostAppsSnapshotReader,
  pass: SnapshotPass,
  context: {
    deployment: CatalogDeployment;
    runtimeRoot: string;
    active: ActiveDeployment;
    declaredBindings: Awaited<ReturnType<typeof readProcessBindings>>;
    applicationProjection:
      | Awaited<ReturnType<typeof readManagedApplicationRuntimeProjection>>
      | undefined;
  },
): Promise<void> {
  const { deployment, active } = context;
  const { capturedAt, options } = pass;
  const passport = active.manifest.managedApplicationRuntime;
  for (const target of active.manifest.targets) {
    const declaredBinding = processBindingForTarget({
      bindings: context.declaredBindings,
      target,
    });
    const application =
      passport?.declaration.runtime.targetId === target.id
        ? context.applicationProjection
        : undefined;
    if (target.kind === 'pm2' && reader.pm2Observer) {
      const raw = await pass.observePm2(target.processName).catch((cause: unknown) => {
        options.signal?.throwIfAborted();
        return unavailableHostAppsPm2Observation(
          pm2ObservationFailure({ reason: 'observer-failed', cause }),
        );
      });
      options.signal?.throwIfAborted();
      pass.rows.push(
        pm2Row({
          deployment,
          target,
          active,
          application,
          capturedAt,
          projection: projectHostAppsPm2Binding({
            observed: normalizeHostAppsPm2Observation(raw),
            declaredBinding,
          }),
        }),
      );
      continue;
    }
    if (target.kind === 'static') {
      pass.rows.push(
        staticRow({
          deployment,
          target,
          releaseSha: active.manifest.releaseSha,
          served: await servedRelease(context.runtimeRoot),
          capturedAt,
          application,
        }),
      );
      continue;
    }
    if (target.kind !== 'systemd' || !target.operator) {
      pass.rows.push(
        unsupportedRow({
          deployment,
          target,
          releaseSha: active.manifest.releaseSha,
          state: 'observer-unknown',
          incident: 'unsupported-contract',
          capturedAt,
          metricStatus: 'unsupported',
          metricSource: 'none',
          application,
        }),
      );
      continue;
    }
    const operatorTarget: OperatorTarget = { ...target, operator: target.operator };
    const cpuSampleKey = `${selector({ ...deployment.identity, targetId: target.id })}\u0000${target.unit}`;
    pass.observedCpuSampleKeys.add(cpuSampleKey);
    try {
      const observation = await pass.observeSystemd(target.unit);
      pass.rows.push(
        systemdOperatorRow({
          deployment,
          target: operatorTarget,
          active,
          declaredBinding,
          observation,
          cpu: reader.cpu.cpuPercent(cpuSampleKey, observation, capturedAt),
          uptimeMs: await uptimeMs(
            observation.activeEnterTimestampMonotonic,
            reader.readUptimeSeconds,
          ),
          application,
          capturedAt,
        }),
      );
    } catch {
      pass.rows.push(
        unsupportedRow({
          deployment,
          target,
          releaseSha: active.manifest.releaseSha,
          state: 'observer-unknown',
          incident: 'observation-failed',
          capturedAt,
          metricStatus: 'observer-failed',
          metricSource: 'systemd-cgroup',
          application,
        }),
      );
      pass.errors.push({
        deployment: deploymentKey(deployment.identity),
        outcome: 'observation-failed',
      });
    }
  }
}

/** Units this node owns that the active manifest no longer names; one that is still running is reported. */
async function ownedUnitRows(
  reader: HostAppsSnapshotReader,
  pass: SnapshotPass,
  deployment: CatalogDeployment,
  active: ActiveDeployment,
): Promise<void> {
  const activeUnits = new Set(
    active.manifest.targets.flatMap((target) =>
      target.kind === 'systemd' ? [target.unit] : [],
    ),
  );
  for (const owned of deployment.ownedSystemdTargets) {
    if (activeUnits.has(owned.unit)) continue;
    try {
      const observation = await pass.observeSystemd(owned.unit);
      if (observation.activeState !== 'active') continue;
      const cpuSampleKey = `${selector({ ...deployment.identity, targetId: owned.id })}\u0000${owned.unit}`;
      pass.observedCpuSampleKeys.add(cpuSampleKey);
      pass.rows.push(
        ownedUnitRow({
          deployment,
          owned,
          active,
          observation,
          cpu: reader.cpu.cpuPercent(cpuSampleKey, observation, pass.capturedAt),
          uptimeMs: await uptimeMs(
            observation.activeEnterTimestampMonotonic,
            reader.readUptimeSeconds,
          ),
          capturedAt: pass.capturedAt,
        }),
      );
    } catch {
      // tolerates: a historical owned unit that cannot be observed; usually it no longer exists, and the report simply omits it.
    }
  }
}

async function recordFallbackPresentation(
  pass: SnapshotPass,
  deployment: CatalogDeployment,
  resolvedRuntimeRoot: string | null,
): Promise<void> {
  if (resolvedRuntimeRoot === null) return;
  const fallbackSha = await resolveFallbackPresentationReleaseSha(
    resolvedRuntimeRoot,
    deployment.releases,
  );
  if (!fallbackSha) return;
  const presentation = await readHostAppReleasePresentation(
    resolvedRuntimeRoot,
    fallbackSha,
  );
  if (presentation)
    pass.presentations.set(deploymentKey(deployment.identity), presentation);
}

/** The rows of one catalog deployment, added to the pass. */
async function deploymentRows(
  reader: HostAppsSnapshotReader,
  pass: SnapshotPass,
  { deployment, inventory, resolvedRuntimeRoot }: DeploymentInventory,
): Promise<void> {
  if (inventory.status !== 'ok') {
    unreadableRows(pass, deployment, inventory);
    await recordFallbackPresentation(pass, deployment, resolvedRuntimeRoot);
    return;
  }
  const active = activeOf(inventory, deployment);
  if (inactiveRows(pass, deployment, inventory, active) || !active) {
    await recordFallbackPresentation(pass, deployment, resolvedRuntimeRoot);
    return;
  }
  const passport = active.manifest.managedApplicationRuntime;
  const runtimeRoot = resolvedRuntimeRoot ?? deployment.runtimeRoot;
  const [declaredBindings, applicationProjection, presentation] = await Promise.all([
    readProcessBindings({
      runtimeRoot,
      activeReleaseSha: active.manifest.releaseSha,
    }),
    passport
      ? readManagedApplicationRuntimeProjection({
          runtimeRoot,
          passport,
        })
      : undefined,
    resolvedRuntimeRoot === null
      ? null
      : readHostAppReleasePresentation(resolvedRuntimeRoot, active.manifest.releaseSha),
  ]);
  if (presentation)
    pass.presentations.set(deploymentKey(deployment.identity), presentation);
  await targetRows(reader, pass, {
    deployment,
    runtimeRoot,
    active,
    declaredBindings,
    applicationProjection,
  });
  await ownedUnitRows(reader, pass, deployment, active);
}

/**
 * The node's view of every deployment in its catalog, read through the observers of both
 * supervisors. An ownership record that cannot be read does not take the snapshot with it: the
 * snapshot is degraded and says which source it could not read.
 */
export function createHostAppsSnapshotReader(reader: HostAppsSnapshotReader) {
  return async function snapshot(
    options: HostAppsReadOptions = {},
  ): Promise<HostAppsSnapshot> {
    options.signal?.throwIfAborted();
    const capturedAt = reader.now().toISOString();
    const catalog = await readHostAppsCatalog(reader.catalogFile);
    const inventories = await Promise.all(
      catalog.deployments.map(async (deployment): Promise<DeploymentInventory> => {
        // tolerates: an unresolved runtime root has no presentation; the inventory reader diagnoses its own input.
        const resolvedRuntimeRoot = await realpath(deployment.runtimeRoot).catch(
          () => null,
        );
        return {
          deployment,
          resolvedRuntimeRoot,
          inventory: await createActiveRuntimeManifestInventoryReader({
            runtimeRoot: resolvedRuntimeRoot ?? deployment.runtimeRoot,
          })(),
        };
      }),
    );
    const pass: SnapshotPass = {
      capturedAt,
      options,
      rows: [],
      presentations: new Map(),
      errors: [],
      observedCpuSampleKeys: new Set<string>(),
      ...(await batchSnapshotObservers(reader, declaredTargets(inventories), options)),
    };
    for (const deployment of inventories) await deploymentRows(reader, pass, deployment);
    reader.cpu.retainOnly(pass.observedCpuSampleKeys);
    const stateRoot = path.dirname(reader.catalogFile);
    let ownership: HostAppsOwnership = EMPTY_HOST_APPS_OWNERSHIP;
    try {
      ownership = await readHostAppsOwnership({
        stateRoot,
        ...(reader.certificates ? { certificates: reader.certificates } : {}),
        now: reader.now,
      });
    } catch (cause) {
      console.error('host-apps-ownership-unavailable', cause);
      pass.errors.push({ deployment: 'node-ownership', outcome: 'observation-failed' });
    }
    pass.rows.sort((left, right) => left.selector.localeCompare(right.selector));
    pass.errors.sort((left, right) => left.deployment.localeCompare(right.deployment));
    const nodeIdentity = await readNodeIdentity(stateRoot);
    const manifests = inventories.flatMap(({ inventory }) =>
      inventory.status === 'ok'
        ? inventory.deployments.map((entry) => entry.manifest)
        : [],
    );
    const repositories = catalogRepositoryKeys(catalog);
    return HostAppsSnapshotSchema.parse({
      schema: 'host-apps-snapshot/v2',
      node:
        nodeIdentity.status === 'installed'
          ? {
              nodeId: nodeIdentity.identity.nodeId,
              assignedAt: nodeIdentity.identity.assignedAt,
            }
          : null,
      catalogRevision: catalog.revision,
      revisionSha256: catalogDigest(catalog),
      capturedAt,
      outcome: pass.errors.length === 0 ? 'ok' : 'degraded',
      rows: pass.rows.map((row) => {
        const release = withHostAppProductRelease(row, manifests);
        const withRepository = withHostAppRepository(release, repositories);
        return withHostAppPresentation(withRepository, pass.presentations);
      }),
      /*
       * Read from the same registries that own these facts. Gathering them here
       * is what turns "the node knows" into "a person can see".
       */
      ownership,
      errors: pass.errors,
    });
  };
}
