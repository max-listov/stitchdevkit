import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import type {
  ReleaseProcessActivationPlan,
  ReleaseProcessContext,
  ReleaseProcessSupervisor,
} from '../contract/adapters.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { permitsStopExit } from '../contract/stop-exit-policy.ts';
import {
  APPLICATION_ACTIVATION_CONTEXT_ENV,
  type ApplicationActivationCoordinator,
} from '../managed-application/application-activation-context.ts';
import type { GenerationWireServiceDriver } from '../node/service/generation-driver.ts';
import type { ProcessStopEvidence } from '../process/process-activation-stop.ts';
import type { ProcessPredecessorStopTimeout } from '../process/process-activation-stop-timeout.ts';
import { ProcessMaintenanceQuiescenceFailure } from '../process/process-maintenance-quiescence-failure.ts';
import { processStopWaves } from '../process/process-stop-order.ts';
import {
  type Pm2MaintenanceQuiescence,
  Pm2MaintenanceQuiescenceSchema,
  quiescenceCandidateBindingsDigest,
} from '../supervisor/pm2-maintenance-quiescence-contract.ts';
import { preparePm2ApplicationActivation } from './pm2-activation-context.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import {
  assertPm2ManagerIdentity,
  maintenanceInstance,
  readPm2ManagerIdentity,
} from './pm2-manager-identity.ts';
import { readAuthenticatedPm2PredecessorBinding } from './pm2-predecessor-binding.ts';
import {
  assertPm2PredecessorResourcesReleased,
  capturePm2PredecessorResources,
} from './pm2-predecessor-resources.ts';
import {
  assertPm2PredecessorStopTimeoutsUnchanged,
  verifyPm2PredecessorStopTimeouts,
} from './pm2-predecessor-stop-timeout.ts';
import type {
  Pm2PredecessorResources,
  Pm2ResourceClosure,
} from './pm2-resource-contract.ts';
import { pm2ResourceClosureOwner } from './pm2-resource-owner.ts';
import { Pm2StopRowSchema, stopInstanceDigest } from './pm2-stop-instance.ts';
import { capturePm2StopLog } from './pm2-stop-log.ts';
import { resolvePm2StopPolicies } from './pm2-stop-policy.ts';
import { preparePm2WireServices } from './pm2-wire-services.ts';

type AdmitInput = Parameters<
  NonNullable<ReleaseProcessSupervisor['admitMaintenance']>
>[1];
type QuiesceInput = Parameters<
  NonNullable<ReleaseProcessSupervisor['quiesceMaintenance']>
>[1];

/** What PM2 admission read before the window opened; the quiescence fences against it. */
interface Pm2MaintenanceAdmission {
  kind: 'pm2-maintenance-admission';
  scope: Awaited<ReturnType<typeof readPm2ManagerIdentity>>;
  apps: Awaited<ReturnType<typeof readApps>>;
  before: Awaited<ReturnType<typeof snapshots>>;
  waves: ReturnType<typeof processStopWaves>;
  policies: Awaited<ReturnType<typeof resolvePm2StopPolicies>>;
  timeoutRows: Awaited<ReturnType<typeof verifyPm2PredecessorStopTimeouts>>;
  predecessorStopTimeouts: ProcessPredecessorStopTimeout[];
  /** Each predecessor's binding, authenticated once: the stop hashes its trees no more. */
  bindings: Map<
    string,
    Awaited<ReturnType<typeof readAuthenticatedPm2PredecessorBinding>>
  >;
  capabilityId: string;
}

function isPm2MaintenanceAdmission(value: unknown): value is Pm2MaintenanceAdmission {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.get(value, 'kind') === 'pm2-maintenance-admission'
  );
}

/**
 * Everything the quiescence of a maintenance window needs to know before it stops anything, read
 * while production still serves: the manager, the rows and their snapshots, each predecessor's
 * authenticated binding, the stop policies and the stop timeouts. It changes nothing, so it runs
 * before the window opens and a refusal here costs no outage.
 */
export async function admitPm2Maintenance(
  context: ReleaseProcessContext,
  input: AdmitInput,
): Promise<Pm2MaintenanceAdmission> {
  const capabilityId = context.project.database?.maintenance?.id;
  if (
    !capabilityId ||
    context.project.processActivation.targetBindingStrategy !== 'disruptive'
  )
    throw new Error('pm2-maintenance-quiescence-requires-disruptive-maintenance');
  const scope = await readPm2ManagerIdentity();
  const apps = await readApps(context.project);
  const before = await snapshots(context, apps);
  const selected = new Set(input.selectedProcesses);
  if (input.processes.some((name) => !selected.has(name)))
    throw new Error('pm2-maintenance-quiescence-process-unselected');
  const processes = getReleaseProcesses(context.project).map((process) => ({
    name: process.name,
    dependsOn: [
      ...new Set([
        ...(process.dependsOn ?? []),
        ...(before[process.name]?.runtimeGeneration?.process.dependsOn ?? []),
      ]),
    ],
  }));
  const registered = new Set(apps.map((app) => app.name));
  processStopWaves(processes, selected, registered);
  const waves = processStopWaves(processes, new Set(input.processes), registered);
  // Every later mutation is admitted before SQL, including selected processes outside the maintenance subset.
  const bindings: Pm2MaintenanceAdmission['bindings'] = new Map();
  for (const name of input.selectedProcesses) {
    const row = apps.find((app) => app.name === name);
    if (!row) continue;
    const snapshot = before[name];
    const generation = snapshot?.runtimeGeneration;
    if (
      !snapshot?.definitionCanonical ||
      snapshot.pid <= 0 ||
      snapshot.status !== 'online' ||
      !generation ||
      generation.stateRoot !== context.stateRoot
    )
      throw new Error(`pm2-maintenance-predecessor-unproven: ${name}`);
    bindings.set(name, await readAuthenticatedPm2PredecessorBinding(name, generation));
  }
  const policies = await resolvePm2StopPolicies({
    context,
    names: input.selectedProcesses,
    snapshots: before,
  });
  const predecessorStopTimeouts: ProcessPredecessorStopTimeout[] = [];
  const timeoutRows = await verifyPm2PredecessorStopTimeouts({
    context,
    activation: quiescencePlanFor(context, input, before),
    names: input.selectedProcesses,
    apps,
    snapshots: before,
    evidence: predecessorStopTimeouts,
  });
  return {
    kind: 'pm2-maintenance-admission',
    scope,
    apps,
    before,
    waves,
    policies,
    timeoutRows,
    predecessorStopTimeouts,
    bindings,
    capabilityId,
  };
}

/** The plan admission and quiescence share: no switch, every row reconciled, nothing started. */
function quiescencePlanFor(
  context: ReleaseProcessContext,
  input: AdmitInput,
  before: Pm2MaintenanceAdmission['before'],
): ReleaseProcessActivationPlan {
  return {
    sameRelease: false,
    previouslyVerified: false,
    targetBindingStrategy: context.project.processActivation.targetBindingStrategy,
    selectedProcesses: input.selectedProcesses,
    bindings: input.bindings,
    actions: Object.fromEntries(
      input.selectedProcesses.map((name) => [name, 'reconcile' satisfies 'reconcile']),
    ),
    before,
    async switchCurrent() {
      throw new Error('Maintenance admission cannot switch current');
    },
  };
}

/**
 * Inside the window: fence what admission read, capture the resources the predecessors hold, run
 * the product's own quiesce and observe that every row stopped cleanly and let go of them. No row
 * is stopped twice, and the stop hashes no predecessor tree again — admission authenticated them;
 * the proofs after it read the trees once more.
 */
export async function quiescePm2Maintenance(
  context: ReleaseProcessContext,
  input: QuiesceInput,
  coordinator?: ApplicationActivationCoordinator,
  wireServiceDriver?: GenerationWireServiceDriver,
): Promise<Pm2MaintenanceQuiescence> {
  if (!isPm2MaintenanceAdmission(input.admission))
    throw new Error('pm2-maintenance-quiescence-requires-its-admission');
  const {
    scope,
    apps,
    before,
    waves,
    policies,
    timeoutRows,
    predecessorStopTimeouts,
    bindings,
    capabilityId,
  } = input.admission;
  /*
   * A row the product's `enter` restarted, or anyone did since admission, is named first: nothing
   * has been prepared for it yet, and its resources would otherwise be read from a pid that left.
   */
  const entered = await readApps(context.project);
  for (const names of waves)
    for (const name of names) {
      const admitted = Pm2StopRowSchema.safeParse(apps.find((app) => app.name === name));
      const current = Pm2StopRowSchema.safeParse(
        entered.find((app) => app.name === name),
      );
      if (
        !admitted.success ||
        !current.success ||
        current.data.pid !== admitted.data.pid ||
        current.data.pm2_env.status !== 'online' ||
        stopInstanceDigest(current.data) !== stopInstanceDigest(admitted.data)
      )
        throw new Error(`pm2-maintenance-predecessor-changed: ${name}`);
    }
  const admission = quiescencePlanFor(context, input, before);
  const wire = await preparePm2WireServices(context, admission, wireServiceDriver);
  const captured = [];
  for (const [wave, names] of waves.entries())
    for (const name of names) {
      const snapshot = before[name];
      const binding = bindings.get(name);
      if (!snapshot || !binding)
        throw new Error(`pm2-maintenance-predecessor-unproven: ${name}`);
      const row = Pm2StopRowSchema.parse(apps.find((app) => app.name === name));
      const resources = await capturePm2PredecessorResources(row.pid);
      captured.push({ name, wave, snapshot, row, binding, resources });
    }
  const environment = await preparePm2ApplicationActivation(
    context,
    admission,
    coordinator,
  );
  const journal = await capturePm2StopLog(scope.logFile);
  const startedAt = new Date().toISOString();
  let issued = false;
  const stops: ProcessStopEvidence[] = [];
  const resourceClosures: Array<{
    name: string;
    resources: Pm2PredecessorResources;
    released: Pm2ResourceClosure;
  }> = [];
  const ownerDigest = pm2ResourceClosureOwner(context);
  try {
    await assertPm2ManagerIdentity(scope);
    await assertPm2PredecessorStopTimeoutsUnchanged({
      context,
      rows: timeoutRows,
      evidence: predecessorStopTimeouts,
    });
    const fresh = await readApps(context.project);
    for (const entry of captured) {
      const current = Pm2StopRowSchema.parse(
        fresh.find((app) => app.name === entry.name),
      );
      if (
        canonicalJson(await maintenanceInstance(entry.row.pid)) !==
          canonicalJson(entry.resources.leader.instance) ||
        current.pid !== entry.row.pid ||
        current.pm2_env.status !== 'online' ||
        stopInstanceDigest(current) !== stopInstanceDigest(entry.row)
      )
        throw new Error(`pm2-maintenance-predecessor-changed: ${entry.name}`);
    }
    for (const entry of captured) await wire?.beforeStop(entry.name);
    // Node publication can take time; preserve the same instance fence immediately before the callback.
    if (wire) {
      const current = await readApps(context.project);
      for (const entry of captured) {
        const row = Pm2StopRowSchema.parse(
          current.find((app) => app.name === entry.name),
        );
        if (
          row.pid !== entry.row.pid ||
          stopInstanceDigest(row) !== stopInstanceDigest(entry.row)
        )
          throw new Error(`pm2-maintenance-predecessor-changed: ${entry.name}`);
      }
    }
    issued = true;
    await input.quiesce();
    const stopped = await readApps(context.project);
    const entries: Pm2MaintenanceQuiescence['entries'] = {};
    for (const entry of captured) {
      const row = Pm2StopRowSchema.parse(stopped.find((app) => app.name === entry.name));
      const exit = await journal.readExit(entry.name, entry.row.pm_id);
      const exact = stopInstanceDigest(row) === stopInstanceDigest(entry.row);
      const clean = permitsStopExit({
        policy: policies[entry.name]?.contract,
        journalCode: exit.code,
        readbackCode: exact ? (row.pm2_env.exit_code ?? null) : null,
        journalSignal: exit.signal,
      });
      const released = await assertPm2PredecessorResourcesReleased(
        entry.resources,
        {},
        ownerDigest,
      );
      resourceClosures.push({ name: entry.name, resources: entry.resources, released });
      entries[entry.name] = {
        snapshot: entry.snapshot,
        binding: entry.binding,
        row: entry.row,
        resources: entry.resources,
        released,
        stop: {
          name: entry.name,
          wave: entry.wave,
          pid: entry.row.pid,
          pmId: entry.row.pm_id,
          instanceDigest: stopInstanceDigest(entry.row),
          startedAt,
          completedAt: new Date().toISOString(),
          exitCode: exact ? (row.pm2_env.exit_code ?? null) : null,
          journalExitCode: exit.code,
          signal: exit.signal,
          status: clean ? 'clean' : 'failed',
          commandIssued: true,
          observedStopped: exact && row.pid === 0 && row.pm2_env.status === 'stopped',
          refusal: clean ? null : 'unclean-exit',
          policy: policies[entry.name] ?? null,
        },
      };
      const completed = entries[entry.name];
      if (!completed) throw new Error('Maintenance stop observation missing');
      stops.push(completed.stop);
    }
    const content = {
      schema: 'pm2-maintenance-quiescence/v2' satisfies 'pm2-maintenance-quiescence/v2',
      sha: context.sha,
      projectId: context.project.id,
      deploymentIdentity: resolveReleaseObservationIdentity(context.project),
      stateRoot: context.stateRoot,
      currentLink: context.currentLink,
      capabilityId,
      scope,
      activation: context.activation ?? null,
      selectedProcesses: [...input.selectedProcesses].sort(),
      candidateBindingsDigest: quiescenceCandidateBindingsDigest(
        input.bindings,
        input.selectedProcesses,
      ),
      candidateBindings: input.bindings,
      entries,
      predecessorStopTimeouts,
      ...(coordinator
        ? {
            applicationActivationContext: environment[APPLICATION_ACTIVATION_CONTEXT_ENV],
          }
        : {}),
      completedAt: new Date().toISOString(),
    };
    /*
     * The proof is checked by the engine before any data changes — after the backup, and again
     * before the migration when a restore point was taken between — not here as well: each check
     * hashes every tree again, and nothing runs between this point and the engine's check.
     */
    return Pm2MaintenanceQuiescenceSchema.parse({
      ...content,
      digest: canonicalDigest(content),
    });
  } catch (originalCause) {
    let cause = originalCause;
    if (wire) {
      try {
        await wire.restoreUnstopped(
          await snapshots(context, await readApps(context.project)),
        );
      } catch (restoration) {
        cause = new AggregateError(
          [cause, restoration],
          'pm2-maintenance-wire-restore-failed',
        );
      }
    }
    if (!issued) throw cause;
    const releases = await Promise.allSettled(
      captured.map(async (entry) => {
        const existing = resourceClosures.find((one) => one.name === entry.name);
        return (
          existing ?? {
            name: entry.name,
            resources: entry.resources,
            released: await assertPm2PredecessorResourcesReleased(
              entry.resources,
              {},
              ownerDigest,
            ),
          }
        );
      }),
    );
    const closures = releases.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );
    throw new ProcessMaintenanceQuiescenceFailure(
      closures.length === captured.length,
      stops,
      cause,
      closures,
    );
  } finally {
    await journal.close();
  }
}
