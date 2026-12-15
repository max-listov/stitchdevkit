import { controlAppsByCall } from '../../apps/typed-control.ts';
import type { RuntimeResource } from '../../contract/runtime-owner.ts';
import type { DeploymentReservationRegistry } from '../../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../../deployment/reservation-registry.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import { pinDevStand, unpinDevStand } from '../../node/dev-stands/policy-store.ts';
import { probeLocalPort } from '../../node/local-port-ownership.ts';
import { nodeRouteOwnership } from '../../node/route/plan.ts';
import { readBootIdentity } from '../../system/boot-identity.ts';
import { createRuntimeEffectDriver } from '../driver/drivers.ts';
import { createRuntimeOperationOwner } from '../operation/operation.ts';
import { createFileRuntimeOperationStore } from '../operation/operation-store.ts';
import { recoverRuntimeTransitions } from '../operation/transition-recovery.ts';
import {
  createFileRuntimeCatalogStore,
  createRuntimeCatalog,
} from '../target/catalog.ts';
import { runtimeOpenChoice } from '../target/endpoints.ts';
import { createRuntimeEventHub } from '../target/events.ts';
import { createRuntimeExternalCloseOwner } from '../target/external-close.ts';
import { runtimeObservedIdentityDigest } from '../target/identity-fence.ts';
import { createObservedTargetRegistry } from '../target/observed-targets.ts';
import { runtimeTargetIdentity } from '../target/plan.ts';
import { installRuntimeAdapters } from './installed-adapters.ts';
import { createInstalledJobs } from './installed-jobs.ts';
import { createInstalledLogReaders } from './installed-logs.ts';
import { createInstalledObservedTargets } from './installed-observed-targets.ts';
import { createRuntimeOwner } from './owner.ts';

export function resolveInstalledRuntimeOpen(input: {
  registry: DeploymentReservationRegistry;
  exposureAddresses:
    | Readonly<Partial<Record<'localhost' | 'tailnet' | 'public', string>>>
    | undefined;
  operationId: string;
  runId: string;
  resource: RuntimeResource;
  endpoint: RuntimeResource['endpoints'][number];
  viewer: 'browser' | 'copy';
}) {
  const lease = input.registry.runtimeLeases.find(
    (entry) =>
      entry.operationId === input.operationId &&
      entry.actionId === input.resource.actionId &&
      (input.resource.port.kind !== 'automatic' ||
        entry.binding === input.endpoint.binding),
  );
  if (!lease && input.resource.port.kind !== 'fixed')
    return {
      status: 'stale-binding',
      reason: 'the immutable run has no live lease for this endpoint',
    };
  if (lease && new Date(lease.expiresAt).getTime() <= Date.now())
    return {
      status: 'stale-binding',
      reason: 'the endpoint lease expired and cannot be opened',
    };
  const host =
    input.endpoint.exposure === 'localhost'
      ? (input.exposureAddresses?.localhost ?? '127.0.0.1')
      : input.exposureAddresses?.[input.endpoint.exposure];
  if (!host)
    return {
      status: 'host-unavailable',
      reason: `the node declares no ${input.endpoint.exposure} endpoint host`,
    };
  const port =
    lease?.port ??
    (input.resource.port.kind === 'fixed' ? input.resource.port.port : null);
  if (port === null)
    return {
      status: 'stale-binding',
      reason: 'the immutable run has no fixed port or live lease for this endpoint',
    };
  return {
    status: 'ok',
    choice: runtimeOpenChoice({
      binding: {
        runId: input.runId,
        actionId: input.resource.actionId,
        endpointId: input.endpoint.id,
        leaseId: lease?.leaseId ?? null,
        host,
        port,
        path: input.endpoint.path,
        exposure: input.endpoint.exposure,
      },
      expectedRunId: input.runId,
      expectedLeaseId: lease?.leaseId ?? null,
      viewer: input.viewer,
      allowedHosts: new Set([host]),
    }),
  };
}

export async function createInstalledRuntimeOwner(input: {
  profile: HostAppsProfile;
  profileFile?: string;
  loadJobs?: () => Promise<NonNullable<HostAppsProfile['jobs']>>;
  platform?: NodeJS.Platform;
  /**
   * Where this machine's boot identity comes from, for a test naming a platform
   * it is not running on. The real one reads the running kernel, which is the
   * point of it — a run binding that survived a reboot would be a lie.
   */
  bootId?: () => Promise<string>;
  /** Override `systemctl` executable path for deterministic tests. */
  systemctl?: string;
  /** Override systemd unit directory when discovering installed dev stands. */
  devStandSystemdUnitDir?: string | null;
}) {
  const platform = input.platform ?? process.platform;
  const currentBoot = input.bootId ?? (() => readBootIdentity(platform));
  const { targetAdapters, capabilities } = await installRuntimeAdapters({
    profile: input.profile,
    platform,
    currentBoot,
    ...(input.systemctl ? { systemctl: input.systemctl } : {}),
  });
  const events = createRuntimeEventHub();
  const store = createFileRuntimeOperationStore(input.profile.stateRoot);
  const driver = createRuntimeEffectDriver(targetAdapters);
  const operations = createRuntimeOperationOwner({
    store,
    driver,
    onChange: (operation) => events.publish(operation),
  });
  const catalog = createRuntimeCatalog(
    createFileRuntimeCatalogStore(input.profile.stateRoot),
  );
  await recoverRuntimeTransitions({ catalog, operations });
  const installedCatalog = await catalog.list();
  for (const definition of installedCatalog.definitions)
    for (const action of definition.actions) await driver.observe(action);
  /*
   * Where an `observationId` comes from on a real node. The close path has always
   * accepted one and nothing published one, so this registry is the half that was
   * missing rather than a convenience: the same ids this listing hands out are the
   * ids `external-close-review` resolves.
   */
  const observations = createObservedTargetRegistry();
  const externalClose = createRuntimeExternalCloseOwner({
    driver,
    observe: async (observationId) => {
      const sighting = await observations.read(observationId);
      if (!sighting) return null;
      const current = await driver.observe(sighting.action);
      if (
        current.status !== 'running' ||
        sighting.identity === null ||
        runtimeObservedIdentityDigest(current.identity) !==
          runtimeObservedIdentityDigest(sighting.identity)
      )
        return null;
      return { ...sighting, identity: current.identity };
    },
  });
  const jobs = await createInstalledJobs({
    profile: input.profile,
    ...(input.loadJobs ? { loadJobs: input.loadJobs } : {}),
    currentBoot,
  });
  return createRuntimeOwner({
    ...(jobs ? { jobs } : {}),
    devStands: {
      pin: (request) =>
        pinDevStand({
          ...request,
          stateRoot: input.profile.stateRoot,
          ...(input.profileFile ? { profileFile: input.profileFile } : {}),
          ...(input.devStandSystemdUnitDir !== undefined
            ? { systemdUnitDir: input.devStandSystemdUnitDir }
            : {}),
        }),
      unpin: (request) =>
        unpinDevStand({
          ...request,
          stateRoot: input.profile.stateRoot,
          ...(input.profileFile ? { profileFile: input.profileFile } : {}),
          ...(input.devStandSystemdUnitDir !== undefined
            ? { systemdUnitDir: input.devStandSystemdUnitDir }
            : {}),
        }),
    },
    /*
     * Who holds a port, read from the kernel's tables rather than by connecting:
     * a port that answers and a port somebody holds are different facts, and the
     * refusal this feeds has to be about the second one.
     *
     * Linux only, and deliberately absent elsewhere. The reader is `/proc/net/tcp`,
     * and on a platform without it every table is unreadable — which the function
     * reports as zero listeners, that is, as `free`. Wiring it there would turn «I
     * cannot look» into «nobody is holding it», and a check that answers a
     * confident wrong thing is worse than one that is not asked. Absent, the plan
     * simply does not ask, which is what the option's absence means.
     */
    ...(platform === 'linux' ? { probePort: probeLocalPort } : {}),
    appsControl: controlAppsByCall(platform, { stateRoot: input.profile.stateRoot }),
    nodeId: input.profile.nodeId,
    bootId: await currentBoot(),
    catalog,
    operations,
    events,
    capabilities,
    externalClose,
    observedTargets: createInstalledObservedTargets({
      profile: input.profile,
      platform,
      currentBoot,
      catalog,
      observations,
      targetAdapters,
    }),
    observe: async (definition) => {
      const observed = new Map();
      for (const action of definition.actions)
        observed.set(runtimeTargetIdentity(action.target), await driver.observe(action));
      return observed;
    },
    ...createInstalledLogReaders({
      profile: input.profile,
      catalog,
      operations,
      observations,
      targetAdapters,
    }),
    open: async ({ operationId, runId, resource, endpoint, viewer }) => {
      const registry = await readDeploymentReservations(input.profile.stateRoot);
      return resolveInstalledRuntimeOpen({
        registry,
        exposureAddresses: nodeRouteOwnership(input.profile).exposureAddresses,
        operationId,
        runId,
        resource,
        endpoint,
        viewer,
      });
    },
  });
}
