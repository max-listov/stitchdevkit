import { randomUUID } from 'node:crypto';
import { canonicalJson } from '../../../src/index.ts';
import {
  type ActiveRuntimeManifestInventoryReadResult,
  readActiveRuntimeManifestInventoryUnderLease,
} from '../read-only/active-runtime-manifest-inventory.ts';
import { withRuntimeManifestRegistryLock } from '../runtime/manifest-registry.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from './catalog.ts';
import type { HostAppRow, HostAppsSnapshot } from './contract.ts';
import {
  type HostAppsEvent,
  type HostAppsRestartResult,
  HostAppsRestartResultSchema,
} from './contract-events.ts';
import {
  createHostAppsControlInvocation,
  type HostAppsControlInvocation,
  type HostAppsControlOptions,
} from './control-options.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import type { createHostAppsEventJournal } from './event-journal.ts';
import type { HostAppsPm2Controller, HostAppsPm2ControlResult } from './pm2/contract.ts';
import type {
  ApplicationStateReadinessContext,
  createHostAppsReadiness,
  ReadinessVerdict,
} from './readiness.ts';
import {
  type HostAppsRestartObservation,
  HostAppsRestartObservationSchema,
  matchesHostAppsRestartObservation,
} from './restart-observation.ts';
import { catalogDigest, deploymentKey, matchingRows } from './row-projection.ts';
import type {
  ActiveDeployment,
  CatalogDeployment,
  OperatorTarget,
} from './snapshot-rows.ts';

type EventJournal = ReturnType<typeof createHostAppsEventJournal>;
type EventBase = Omit<HostAppsEvent, 'at' | 'phase' | 'outcome'>;
type ActiveTarget = ActiveDeployment['manifest']['targets'][number];
type Refusal = { status: 'stale-revision' | 'unsupported-contract' };
type Pm2ActiveTarget = Extract<ActiveTarget, { kind: 'pm2' }>;
/** What a systemd restart needs from the manifest, decided before anything is written. */
interface SystemdSelection {
  boot: NonNullable<OperatorTarget['operator']['boot']>;
  readinessContext: ApplicationStateReadinessContext | undefined;
}

/** What a restart reads, decides with and writes to. */
interface HostAppsRestarter {
  catalogFile: string;
  now: () => Date;
  driver: HostAppsDriver;
  pm2Controller: HostAppsPm2Controller | undefined;
  snapshot: (options?: HostAppsControlOptions) => Promise<HostAppsSnapshot>;
  waitForReadiness: ReturnType<typeof createHostAppsReadiness>['waitForReadiness'];
  events: Pick<
    EventJournal,
    'appendEvent' | 'appendCancelledEvent' | 'updatePendingRestart'
  >;
}

/** What a restart holds once the manifest registry and the catalog agree the row is still current. */
interface FencedRestart<Selected> {
  selected: Selected;
  active: ActiveDeployment;
  deployment: CatalogDeployment;
  invocationId: string;
  eventBase: EventBase;
  /** Records one phase of the restart in the event journal. */
  emit: (phase: HostAppsEvent['phase'], outcome: string) => Promise<void>;
}

const sameIdentity = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);

export function createHostAppsRestarter(config: HostAppsRestarter) {
  const { catalogFile, now, driver, events } = config;

  /**
   * Runs one restart under the two locks that fence it: the manifest registry of the deployment
   * and the catalog. `select` decides whether the active manifest still names the row's target the
   * way the row says; what it returns is handed on to the restart itself.
   */
  async function fenced<Selected>(input: {
    row: HostAppRow;
    before: HostAppsSnapshot;
    select: (
      active: ActiveDeployment,
      target: ActiveTarget | undefined,
      deployment: CatalogDeployment,
    ) => { selected: Selected } | Refusal;
    /** A check that needs the catalog lock held and can refuse before anything is written. */
    precheck?: (selected: Selected) => Promise<Refusal | null>;
    run: (restart: FencedRestart<Selected>) => Promise<HostAppsRestartResult>;
    control: HostAppsControlInvocation;
  }): Promise<HostAppsRestartResult> {
    const { row, before, control } = input;
    const catalog = await readHostAppsCatalog(catalogFile);
    const deployment = catalog.deployments.find(
      (entry) => deploymentKey(entry.identity) === deploymentKey(row.identity),
    );
    if (!deployment) return { status: 'stale-revision' };
    const invocationId = randomUUID();
    return withRuntimeManifestRegistryLock(deployment.runtimeRoot, async () => {
      const inventory: ActiveRuntimeManifestInventoryReadResult =
        await readActiveRuntimeManifestInventoryUnderLease(deployment.runtimeRoot);
      if (inventory.status !== 'ok') return { status: 'stale-revision' };
      const active = inventory.deployments.find((entry) =>
        sameIdentity(entry.manifest.identity, deployment.identity),
      );
      const activeTarget = active?.manifest.targets.find(
        (entry) => entry.id === row.identity.targetId,
      );
      if (!active || active.manifest.releaseSha !== row.releaseSha)
        return { status: 'stale-revision' };
      const chosen = input.select(active, activeTarget, deployment);
      if (!('selected' in chosen)) return chosen;
      return withHostAppsCatalogLock(catalogFile, async () => {
        const lockedCatalog = await readHostAppsCatalog(catalogFile);
        if (
          lockedCatalog.revision !== before.catalogRevision ||
          catalogDigest(lockedCatalog) !== before.revisionSha256
        )
          return { status: 'stale-revision' };
        const refusal = await input.precheck?.(chosen.selected);
        if (refusal) return refusal;
        const eventBase: EventBase = {
          schema: 'host-apps-event/v1',
          invocationId,
          action: 'restart',
          identity: row.identity,
          catalogRevision: lockedCatalog.revision,
          catalogRevisionSha256: catalogDigest(lockedCatalog),
          inventoryRevisionSha256: inventory.revisionSha256,
        };
        const emit = (phase: HostAppsEvent['phase'], outcome: string) =>
          events.appendEvent({ ...eventBase, at: now().toISOString(), phase, outcome });
        await events.updatePendingRestart(invocationId, true);
        await emit('intent', 'authorized');
        control.signal.throwIfAborted();
        control.accepted = true;
        control.invocationId = invocationId;
        return input.run({
          selected: chosen.selected,
          active,
          deployment,
          invocationId,
          eventBase,
          emit,
        });
      });
    }).then((result) => HostAppsRestartResultSchema.parse(result));
  }

  async function restartPm2(
    row: HostAppRow,
    before: HostAppsSnapshot,
    control: HostAppsControlInvocation,
  ): Promise<HostAppsRestartResult> {
    const controller = config.pm2Controller;
    if (
      !controller ||
      row.binding?.status !== 'verified' ||
      row.instance?.kind !== 'pm2' ||
      !row.instance.scope
    )
      return { status: 'unsupported-contract' };
    const binding = row.binding;
    return fenced<Pm2ActiveTarget>({
      row,
      before,
      control,
      select: (_active, target) =>
        target?.kind === 'pm2' ? { selected: target } : { status: 'stale-revision' },
      run: async ({ selected: target, invocationId, eventBase, emit }) => {
        const controlled = await controller
          .restart(
            {
              processName: target.processName,
              expectedReleaseSha: binding.releaseSha,
              expectedReleaseRoot: binding.releaseRoot,
              ...(row.instance ? { expectedInstance: row.instance } : {}),
            },
            control,
          )
          .catch((): HostAppsPm2ControlResult => {
            if (control.signal.aborted) return control.cancelled();
            return { status: 'failed' };
          });
        if (controlled.status === 'cancelled') {
          await events.appendCancelledEvent(eventBase);
          if (controlled.effect === 'not-started')
            await events.updatePendingRestart(invocationId, false);
          return { ...controlled, invocationId };
        }
        if (controlled.status === 'restarted') {
          await emit('mutated', 'pm2-restarted');
          await emit('succeeded', 'ready');
          await events.updatePendingRestart(invocationId, false);
          return { status: 'restarted', invocationId };
        }
        if (controlled.status === 'not-ready') {
          await emit('mutated', 'pm2-restarted');
          await emit('failed', controlled.reason);
          await events.updatePendingRestart(invocationId, false);
          return { status: 'not-ready', invocationId, reason: controlled.reason };
        }
        await emit(
          controlled.status === 'failed' ? 'failed' : 'refused',
          controlled.status === 'failed' ? 'pm2-restart-failed' : controlled.status,
        );
        await events.updatePendingRestart(invocationId, false);
        return controlled.status === 'failed'
          ? { status: 'failed', invocationId }
          : { status: controlled.status };
      },
    });
  }

  async function restartSystemd(
    row: HostAppRow,
    unit: string,
    before: HostAppsSnapshot,
    expected: HostAppsRestartObservation | undefined,
    control: HostAppsControlInvocation,
  ): Promise<HostAppsRestartResult> {
    return fenced<SystemdSelection>({
      row,
      before,
      control,
      select: (active, target, deployment) => {
        if (target?.kind !== 'systemd' || target.unit !== unit || !target.operator)
          return { status: 'stale-revision' };
        const boot = target.operator.boot;
        if (!boot) return { status: 'unsupported-contract' };
        const passport = active.manifest.managedApplicationRuntime;
        const readinessContext: ApplicationStateReadinessContext | undefined =
          passport && passport.declaration.runtime.targetId === row.identity.targetId
            ? {
                runtimeRoot: deployment.runtimeRoot,
                passport,
                requireFreshState: true,
                /* Marked before anything is restarted, not after it returns. */
                markedAt: now().toISOString(),
              }
            : undefined;
        return { selected: { boot, readinessContext } };
      },
      precheck: async () => {
        if (!expected) return null;
        const current = await driver.observe(unit, control);
        return expected.instance.kind !== 'systemd' ||
          current.invocationId !== expected.instance.invocationId ||
          current.pid !== expected.instance.pid
          ? { status: 'stale-revision' }
          : null;
      },
      run: async ({
        selected: { boot, readinessContext },
        invocationId,
        eventBase,
        emit,
      }) => {
        try {
          const restartTimeoutMs =
            boot.stopTimeoutMs !== undefined
              ? Math.max(control.timeoutMs, boot.stopTimeoutMs + 30_000)
              : control.timeoutMs;
          await driver.restart(unit, {
            signal: control.signal,
            timeoutMs: restartTimeoutMs,
          });
        } catch {
          if (control.signal.aborted) {
            await events.appendCancelledEvent(eventBase);
            return control.cancelled();
          }
          await emit('failed', 'systemd-restart-failed');
          await events.updatePendingRestart(invocationId, false);
          return { status: 'failed', invocationId };
        }
        await emit('mutated', 'systemd-restarted');
        let verdict: ReadinessVerdict;
        try {
          verdict = await config.waitForReadiness(boot.probe, readinessContext, control);
        } catch (error) {
          if (!control.signal.aborted) throw error;
          await events.appendCancelledEvent(eventBase);
          return control.cancelled();
        }
        const readiness = verdict.outcome;
        if (readiness !== 'ready') {
          await emit('failed', readiness);
          await events.updatePendingRestart(invocationId, false);
          if (readiness === 'probe-failed') return { status: 'failed', invocationId };
          return { status: 'not-ready', invocationId, reason: 'readiness-timeout' };
        }
        await emit('readiness', 'probe-passed');
        await emit('succeeded', 'ready');
        await events.updatePendingRestart(invocationId, false);
        return { status: 'restarted', invocationId };
      },
    });
  }

  async function restartUnderInvocation(
    target: string,
    observed: HostAppsRestartObservation | undefined,
    control: HostAppsControlInvocation,
  ): Promise<HostAppsRestartResult> {
    const expected = observed
      ? HostAppsRestartObservationSchema.parse(observed)
      : undefined;
    control.signal.throwIfAborted();
    const before = await config.snapshot(control);
    const matches = matchingRows(before.rows, target);
    if (matches.length === 0) return { status: 'not-found' };
    if (matches.length > 1) return { status: 'ambiguous-target' };
    const row = matches[0];
    if (!row) return { status: 'not-found' };
    if (expected && !matchesHostAppsRestartObservation(expected, before, row))
      return { status: 'stale-revision' };
    if (row.contract === 'pm2') return restartPm2(row, before, control);
    if (row.contract !== 'operator-v1' || !row.unit)
      return { status: 'unsupported-contract' };
    return restartSystemd(row, row.unit, before, expected, control);
  }

  return async function restart(
    target: string,
    observed?: HostAppsRestartObservation,
    options: HostAppsControlOptions = {},
  ): Promise<HostAppsRestartResult> {
    const control = createHostAppsControlInvocation(options);
    try {
      return await restartUnderInvocation(target, observed, control);
    } catch (error) {
      if (control.signal.aborted) return control.cancelled();
      throw error;
    } finally {
      control.close();
    }
  };
}
