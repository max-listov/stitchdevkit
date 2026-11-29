import { canonicalJson } from '../../../src/index.ts';
import type { ProcessActivationResult } from '../process/process-activation.ts';
import { ProcessActivationFailure } from '../process/process-activation.ts';
import { sameInstance } from '../process/process-binding.ts';
import { quiescenceCandidateBindingsDigest } from '../supervisor/pm2-maintenance-quiescence-contract.ts';
import { preparePm2ApplicationActivation } from './pm2-activation-context.ts';
import type { Pm2ActivationRun, Pm2PriorState } from './pm2-activation-run.ts';
import {
  hasProvenPm2BootDefinition,
  isEngineBoundPm2App,
  pm2ReleaseBinding,
} from './pm2-definition.ts';
import { assertCanonicalRuntimeBinding, readApps, snapshots } from './pm2-inspection.ts';
import { assertPm2MaintenanceQuiesced } from './pm2-maintenance-quiescence-read.ts';
import { preparePm2WireServices } from './pm2-wire-services.ts';

/** Reading is the first operation timed; the predecessor stop timeouts are filled in as they are proven. */
async function inspectApps(run: Pm2ActivationRun) {
  const startedAt = Date.now();
  const apps = await readApps(run.context.project);
  run.operations.push({
    id: 'inspect',
    durationMs: Date.now() - startedAt,
    predecessorStopTimeouts: run.predecessorStopTimeouts,
  });
  return apps;
}

/** Does any reconcile move a process to a release it is not bound to, and is any of them unbound? */
function bindingChange(run: Pm2ActivationRun, appByName: Pm2PriorState['appByName']) {
  const { input } = run;
  const firstAdoptions = Object.entries(input.actions).flatMap(([name, action]) => {
    const app = appByName.get(name);
    return action === 'reconcile' && app && !isEngineBoundPm2App(app) ? [name] : [];
  });
  const targetBindingChange = Object.entries(input.actions).some(([name, action]) => {
    const app = appByName.get(name);
    const intendedSha = input.bindings[name]?.sha;
    const binding = app ? pm2ReleaseBinding(app) : null;
    return (
      action === 'reconcile' &&
      app !== undefined &&
      intendedSha !== undefined &&
      (!binding?.canonical || binding.sha !== intendedSha)
    );
  });
  return { firstAdoptions, targetBindingChange };
}

/** A node that was quiesced for maintenance already stopped these; their snapshots are the predecessors. */
async function adoptQuiescence(
  run: Pm2ActivationRun,
  currentSnapshots: Pm2PriorState['currentSnapshots'],
): Promise<void> {
  const { context, input, progress } = run;
  const quiescence = input.maintenanceQuiescence;
  if (!quiescence) return;
  await assertPm2MaintenanceQuiesced(context, quiescence);
  if (
    quiescence.candidateBindingsDigest !==
      quiescenceCandidateBindingsDigest(input.bindings, input.selectedProcesses) ||
    canonicalJson([...input.selectedProcesses].sort()) !==
      canonicalJson(quiescence.selectedProcesses)
  )
    throw new Error('pm2-maintenance-quiescence-candidate-mismatch');
  for (const [name, entry] of Object.entries(quiescence.entries)) {
    if (input.actions[name] !== 'reconcile')
      throw new Error(`pm2-maintenance-quiescence-action-mismatch: ${name}`);
    currentSnapshots[name] = entry.snapshot;
  }
  progress.predecessorStop = 'attempted';
}

function assertBootDefinitionsProven(
  run: Pm2ActivationRun,
  prior: Pick<Pm2PriorState, 'appByName' | 'currentSnapshots'>,
): void {
  const { context } = run;
  for (const [name, value] of Object.entries(prior.currentSnapshots)) {
    if (!value.releaseSha || value.releaseSha === context.sha) continue;
    const app = prior.appByName.get(name);
    if (
      !app ||
      !value.releaseRoot ||
      !hasProvenPm2BootDefinition(context, app, {
        sha: value.releaseSha,
        releaseRoot: value.releaseRoot,
        runtimeGeneration: value.runtimeGeneration,
        ...(value.releaseEnvironment
          ? { releaseEnvironment: value.releaseEnvironment }
          : {}),
        outputs: {},
      })
    )
      throw new Error(`Historical PM2 boot definition is unproven: ${name}`);
  }
}

/** Read the registry and the processes, prepare Wire, and refuse what cannot be activated at all. */
export async function readPriorState(run: Pm2ActivationRun): Promise<Pm2PriorState> {
  const { context, input, config } = run;
  const apps = await inspectApps(run);
  const appByName = new Map(apps.map((app) => [app.name, app]));
  const { firstAdoptions, targetBindingChange } = bindingChange(run, appByName);
  if (firstAdoptions.length > 0 && input.targetBindingStrategy === 'zero-downtime') {
    throw new Error(
      `Zero-downtime activation cannot adopt unbound PM2 processes: ${firstAdoptions.join(', ')}; use the explicit disruptive strategy for the first canonical reconcile`,
    );
  }
  const currentSnapshots = await snapshots(context, apps, input.bindings);
  run.wire = await preparePm2WireServices(
    context,
    { ...input, before: currentSnapshots },
    config.wireServiceDriver,
  );
  await adoptQuiescence(run, currentSnapshots);
  assertBootDefinitionsProven(run, { appByName, currentSnapshots });
  return { apps, appByName, currentSnapshots, targetBindingChange };
}

/** A process the plan leaves alone must still be the instance the plan was made against. */
export async function assertSkippedProcessesUnchanged(
  run: Pm2ActivationRun,
  prior: Pm2PriorState,
): Promise<void> {
  const { context, input, operations } = run;
  for (const [name, action] of Object.entries(input.actions)) {
    if (action !== 'skip') continue;
    const binding = input.bindings[name];
    const before = input.before[name];
    const current = prior.currentSnapshots[name];
    if (!binding || !before || !current || !sameInstance(before, current)) {
      throw new ProcessActivationFailure(
        `Skipped process changed before PM2 mutation: ${name}`,
        {
          actions: input.actions,
          after: prior.currentSnapshots,
          observation: 'complete',
          operations,
        },
      );
    }
    await assertCanonicalRuntimeBinding(
      context,
      prior.appByName.get(name),
      current,
      binding,
    );
  }
}

/** A binding change with zero downtime is the supervisor's overlap, not this module's mutation. */
export async function handOffTargetBinding(
  run: Pm2ActivationRun,
): Promise<ProcessActivationResult> {
  const { context, input, config } = run;
  if (!config.targetBindingHandoff) {
    throw new Error(
      'PM2 target-binding handoff is unsupported: declare a generation-scoped overlap and traffic-switch capability',
    );
  }
  const applicationActivationEnvironment = await preparePm2ApplicationActivation(
    context,
    input,
    config.applicationLifecycle,
  );
  const result = await config.targetBindingHandoff(context, {
    ...input,
    applicationActivationEnvironment,
  });
  if (result.handoff?.mode !== 'target-binding') {
    throw new Error('PM2 target-binding handoff returned no lifecycle evidence');
  }
  return result;
}
