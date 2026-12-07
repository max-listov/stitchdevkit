import path from 'node:path';
import { z } from 'zod';
import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import { readPrivateRuntimeEnvironment } from '../engine/env.ts';
import { deployLockFile } from '../engine/layout.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import { ProcessActivationEvidenceSchema } from '../process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../process/process-binding.ts';
import { sameInstance, sameProcessStartTime } from '../process/process-binding.ts';
import { savePm2Dump } from '../supervisor/pm2-save.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import { hasProvenPm2BootDefinition } from './pm2-definition.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { mutateProcesses } from './pm2-mutation.ts';
import { assertPm2ReplacementResourcesReleased } from './pm2-replacement-probe.ts';
import { reservePm2ReplacementRecovery } from './pm2-replacement-recovery.ts';
import { parsePm2StopRow, stopInstanceDigest } from './pm2-stop-instance.ts';
import { readAuthenticatedPm2PredecessorForContext } from './pm2-stop-policy.ts';

type PredecessorReady = (input: {
  name: string;
  binding: ReleaseProcessBinding;
  snapshot: ReleaseProcessSnapshot;
  signal: AbortSignal;
}) => Promise<void>;
const ReadinessTimeoutMsSchema = z.number().int().min(100).max(900000).default(30000);

async function assertPredecessorReady(input: {
  callback: PredecessorReady;
  name: string;
  binding: ReleaseProcessBinding;
  snapshot: ReleaseProcessSnapshot;
  timeoutMs: number;
}) {
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      input.callback({
        name: input.name,
        binding: input.binding,
        snapshot: input.snapshot,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          const error = new Error(
            `pm2-predecessor-restore-readiness-timeout: ${input.name}`,
          );
          controller.abort(error);
          reject(error);
        }, input.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

/** Restore only interrupted predecessor rows. This never activates or verifies the candidate. */
export async function restoreStoppedPm2Predecessors(input: {
  context: ReleaseProcessContext;
  evidence: ProcessActivationEvidence;
  assertReady?: PredecessorReady;
  readinessTimeoutMs?: number;
}) {
  const runtimeRoot = path.resolve(releaseRuntimeRoot(input.context.project));
  if (
    input.context.project.processSupervisor.id !== 'pm2' ||
    input.context.stateRoot !== path.join(runtimeRoot, 'state') ||
    input.context.currentLink !== path.join(runtimeRoot, 'current') ||
    input.context.releaseRoot !== path.join(runtimeRoot, 'releases', input.context.sha)
  )
    throw new Error('pm2-predecessor-restore-context-mismatch');
  const evidence = ProcessActivationEvidenceSchema.parse(input.evidence);
  return withKernelFileLock(deployLockFile(runtimeRoot), () =>
    restoreOwned({
      ...input,
      evidence,
      readinessTimeoutMs: ReadinessTimeoutMsSchema.parse(input.readinessTimeoutMs),
    }),
  );
}

async function restoreOwned(input: {
  context: ReleaseProcessContext;
  evidence: ProcessActivationEvidence;
  assertReady?: PredecessorReady;
  readinessTimeoutMs: number;
}) {
  const { evidence } = input;
  if (
    evidence.progress?.candidateStart !== 'not-attempted' ||
    evidence.progress.activationCompleted ||
    evidence.progress.currentSwitch !== 'not-attempted'
  )
    throw new Error('pm2-predecessor-restore-boundary-unproven');
  const stops = evidence.operations.flatMap((operation) => operation.stops ?? []);
  const restoreNames = stops
    .filter((stop) => stop.commandIssued && stop.observedStopped === true)
    .map((stop) => stop.name);
  if (restoreNames.length === 0 || new Set(restoreNames).size !== restoreNames.length)
    throw new Error('pm2-predecessor-restore-selection-unproven');
  const { context } = input;
  /* A restore is its own operation: it reads the deployment's private file once, here. */
  const privateEnvironment = await readPrivateRuntimeEnvironment(
    context.project.environmentFile,
  );
  const declaredNames = getReleaseProcesses(context.project).map(
    (process) => process.name,
  );
  const names = Object.keys(evidence.before).sort();
  const newNames = declaredNames.filter((name) => !names.includes(name));
  if (
    names.some((name) => !declaredNames.includes(name)) ||
    restoreNames.some((name) => !names.includes(name))
  )
    throw new Error('pm2-predecessor-restore-process-unknown');
  const apps = await readApps(context.project);
  const beforeRestore = await snapshots(context, apps);
  if (newNames.some((name) => apps.some((app) => app.name === name)))
    throw new Error('pm2-predecessor-restore-new-process-drift');
  const bindings: Record<string, ReleaseProcessBinding> = {};
  const actions: Record<string, ReleaseProcessAction> = {};
  for (const name of names) {
    const captured = evidence.before[name];
    const generation = captured?.runtimeGeneration;
    const live = beforeRestore[name];
    if (!captured || !generation || !captured.definitionCanonical)
      throw new Error(`pm2-predecessor-restore-binding-unproven: ${name}`);
    const binding = evidence.predecessorBindings?.[name];
    if (
      !binding ||
      binding.sha !== captured.releaseSha ||
      binding.runtimeGeneration?.digest !== generation.digest ||
      canonicalJson(
        await readAuthenticatedPm2PredecessorForContext(context, name, generation),
      ) !== canonicalJson(binding)
    )
      throw new Error(`pm2-predecessor-restore-bytes-unproven: ${name}`);
    bindings[name] = binding;
    const app = apps.find((row) => row.name === name);
    if (!restoreNames.includes(name)) {
      if (
        !live ||
        !sameInstance(captured, live) ||
        live.releaseSha !== captured.releaseSha ||
        live.status !== 'online'
      )
        throw new Error(`pm2-predecessor-restore-untouched-drift: ${name}`);
      actions[name] = 'skip';
      continue;
    }
    const stop = stops.find((entry) => entry.name === name);
    if (stop?.removed && !app && captured.definitionCanonical && stop.instanceDigest) {
      actions[name] = 'reconcile';
      continue;
    }
    if (
      !stop ||
      !app ||
      !live ||
      app.pid !== 0 ||
      app.pm2_env.status !== 'stopped' ||
      !stop.instanceDigest ||
      stopInstanceDigest(parsePm2StopRow(app)) !== stop.instanceDigest ||
      !sameProcessStartTime(captured, live) ||
      !hasProvenPm2BootDefinition(context, app, binding)
    )
      throw new Error(`pm2-predecessor-restore-instance-drift: ${name}`);
    // A stopped row retains its authenticated definition. Reload starts that predecessor without a delete.
    actions[name] = 'reload';
  }
  // Restore providers before dependents. A separate invocation per row preserves mixed-generation environments.
  const restoreOrder = stops
    .filter((stop) => restoreNames.includes(stop.name))
    .sort((a, b) => b.wave - a.wave || a.name.localeCompare(b.name));
  const registeredNames = new Set(apps.map((app) => app.name));
  const completeReplacementRecovery = await reservePm2ReplacementRecovery({
    context,
    evidence,
  });
  const restored: Record<string, ReleaseProcessSnapshot> = {};
  for (const stop of restoreOrder) {
    const action = actions[stop.name];
    if (!action)
      throw new Error(`pm2-predecessor-restore-selection-unproven: ${stop.name}`);
    const freshApps = await readApps(context.project);
    const fresh = await snapshots(context, freshApps);
    if (newNames.some((name) => freshApps.some((app) => app.name === name)))
      throw new Error('pm2-predecessor-restore-new-process-drift');
    const liveRow = freshApps.find((app) => app.name === stop.name);
    if (
      stop.removed
        ? liveRow !== undefined
        : liveRow?.pid !== 0 ||
          liveRow.pm2_env.status !== 'stopped' ||
          !stop.instanceDigest ||
          stopInstanceDigest(parsePm2StopRow(liveRow)) !== stop.instanceDigest
    )
      throw new Error(`pm2-predecessor-restore-instance-drift: ${stop.name}`);
    for (const name of names.filter(
      (name) => actions[name] === 'skip' || restored[name] !== undefined,
    )) {
      const captured = restored[name] ?? evidence.before[name];
      const observed = fresh[name];
      if (
        !captured ||
        !observed ||
        observed.status !== 'online' ||
        !sameInstance(captured, observed)
      )
        throw new Error(`pm2-predecessor-restore-untouched-drift: ${name}`);
    }
    const retainedBinding = bindings[stop.name];
    if (
      !retainedBinding?.runtimeGeneration ||
      canonicalJson(
        await readAuthenticatedPm2PredecessorForContext(
          context,
          stop.name,
          retainedBinding.runtimeGeneration,
        ),
      ) !== canonicalJson(retainedBinding)
    )
      throw new Error(`pm2-predecessor-restore-bytes-unproven: ${stop.name}`);
    if (stop.replacement) await assertPm2ReplacementResourcesReleased(stop.replacement);
    await mutateProcesses({
      context,
      bindings,
      registeredNames,
      privateEnvironment,
      restoresPredecessor: true,
      actions: Object.fromEntries(
        names.map((name) => [name, name === stop.name ? action : 'skip']),
      ),
    });
    registeredNames.add(stop.name);
    const observed = (await snapshots(context, await readApps(context.project)))[
      stop.name
    ];
    const binding = bindings[stop.name];
    if (
      !observed ||
      !binding ||
      observed.status !== 'online' ||
      !observed.definitionCanonical ||
      observed.releaseSha !== binding.sha ||
      observed.releaseRoot !== binding.releaseRoot ||
      observed.runtimeGeneration?.digest !== binding.runtimeGeneration?.digest
    )
      throw new Error(`pm2-predecessor-restore-readback: ${stop.name}`);
    if (input.assertReady)
      await assertPredecessorReady({
        callback: input.assertReady,
        name: stop.name,
        binding,
        snapshot: observed,
        timeoutMs: input.readinessTimeoutMs,
      });
    restored[stop.name] = observed;
  }
  const after = await snapshots(context, await readApps(context.project));
  if (newNames.some((name) => after[name] !== undefined))
    throw new Error('pm2-predecessor-restore-new-process-drift');
  for (const name of names) {
    const captured = evidence.before[name];
    const live = after[name];
    if (
      !captured ||
      !live ||
      live.status !== 'online' ||
      !live.definitionCanonical ||
      live.releaseSha !== captured.releaseSha ||
      live.runtimeGeneration?.digest !== captured.runtimeGeneration?.digest ||
      !sameInstance(restored[name] ?? captured, live)
    )
      throw new Error(`pm2-predecessor-restore-readback: ${name}`);
  }
  await savePm2Dump(context.stateRoot);
  await completeReplacementRecovery?.();
  return {
    status: 'predecessor-restored',
    readiness: input.assertReady ? 'checked' : 'not-checked',
    restoredProcesses: restoreNames.sort(),
    after,
  };
}
