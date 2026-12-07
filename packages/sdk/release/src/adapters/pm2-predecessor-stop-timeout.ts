import { realpath } from 'node:fs/promises';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import type {
  ReleaseProcessActivationPlan,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { ProcessPredecessorStopTimeout } from '../process/process-activation-stop-timeout.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { sameInstance } from '../process/process-binding.ts';
import { assertRuntimeGeneration } from '../runtime/generation.ts';
import type { RuntimeGeneration } from '../runtime/generation-contract.ts';
import { readRuntimeGeneration } from '../runtime/generation-read.ts';
import type { Pm2App } from './pm2-definition.ts';
import { readApps } from './pm2-inspection.ts';
import {
  type Pm2StopRow,
  pm2StopRowReleaseRoot,
  pm2StopRowReleaseSha,
  safeParsePm2StopRow,
  stopInstanceDigest,
} from './pm2-stop-instance.ts';
import { readAuthenticatedPm2PredecessorForContext } from './pm2-stop-policy.ts';

type StopWindow = Pick<RuntimeGeneration['process'], 'stopTimeoutMs'>;

export function requiredPm2StopTimeoutMs(
  purpose: NonNullable<ReleaseProcessContext['activation']>['purpose'] | undefined,
  predecessor: StopWindow,
  successor: StopWindow,
): number | undefined {
  if (purpose === 'rollback' || purpose === 'recovery') return predecessor.stopTimeoutMs;
  const windows = [predecessor.stopTimeoutMs, successor.stopTimeoutMs].filter(
    (value) => value !== undefined,
  );
  return windows.length ? Math.max(...windows) : undefined;
}

/** Stock PM2 cannot separately update and read a live row's kill_timeout before stopping it. */
export async function verifyPm2PredecessorStopTimeouts(input: {
  context: ReleaseProcessContext;
  activation: ReleaseProcessActivationPlan;
  names: readonly string[];
  apps: readonly Pm2App[];
  snapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  evidence: ProcessPredecessorStopTimeout[];
}): Promise<Record<string, Pm2StopRow>> {
  const admitted: Record<string, Pm2StopRow> = {};
  const failures: Error[] = [];
  for (const name of input.names) {
    const app = input.apps.find((entry) => entry.name === name);
    // Starting an absent/stopped row restores a definition; it does not signal a live process.
    if (!app || (app.pid === 0 && app.pm2_env.status === 'stopped')) continue;
    const binding = input.activation.bindings[name];
    if (!binding)
      throw new Error(`pm2-predecessor-stop-timeout-binding-missing: ${name}`);
    const successor = binding.runtimeGeneration
      ? assertRuntimeGeneration(
          binding.runtimeGeneration,
          name,
          binding,
          input.context.stateRoot,
        )
      : await readRuntimeGeneration(input.context, name, binding);
    const snapshot = input.snapshots[name];
    const generation = snapshot?.runtimeGeneration;
    const required = requiredPm2StopTimeoutMs(
      input.context.activation?.purpose,
      generation?.process ?? {},
      successor.process,
    );
    if (required === undefined) continue;
    const parsed = safeParsePm2StopRow(app);
    const row = parsed.success ? parsed.data : undefined;
    const record: ProcessPredecessorStopTimeout = {
      name,
      pid: row && row.pid > 0 ? row.pid : null,
      pmId: row?.pm_id ?? null,
      releaseSha: generation?.sha ?? null,
      generationDigest: generation?.digest ?? null,
      instanceDigest: row ? stopInstanceDigest(row) : null,
      instance: null,
      declaredTimeoutMs: generation?.process.stopTimeoutMs ?? null,
      effectiveTimeoutMs: row?.pm2_env.kill_timeout ?? null,
      requiredTimeoutMs: required,
      source: row?.pm2_env.kill_timeout === undefined ? 'unknown' : 'pm2-row',
      verdict: 'refused',
      refusal: null,
      checkedAt: new Date().toISOString(),
      commandIssued: false,
    };
    input.evidence.push(record);
    const refuse = (code: string, cause?: unknown) => {
      record.refusal = code;
      failures.push(
        new Error(
          `${code}: ${name}; pid=${record.pid ?? 'unknown'}; observed=${record.effectiveTimeoutMs ?? 'unknown'}ms; required=${required}ms; sha=${record.releaseSha ?? 'unknown'}; stock PM2 cannot adopt a live predecessor timeout before stop`,
          cause === undefined ? undefined : { cause },
        ),
      );
    };
    const before = input.activation.before[name];
    if (
      !row ||
      !generation ||
      !snapshot ||
      !before ||
      row.pid <= 0 ||
      row.pm2_env.status !== 'online' ||
      !snapshot.definitionCanonical ||
      !sameInstance(before, snapshot) ||
      before.cwd !== snapshot.cwd ||
      before.executable !== snapshot.executable ||
      before.releaseSha !== generation.sha ||
      before.releaseRoot !== generation.releaseRoot ||
      before.runtimeGeneration?.digest !== generation.digest ||
      generation.stateRoot !== input.context.stateRoot ||
      generation.process.name !== name ||
      generation.sha !== pm2StopRowReleaseSha(row) ||
      generation.releaseRoot !== pm2StopRowReleaseRoot(row)
    ) {
      refuse(
        'pm2-predecessor-stop-timeout-instance-unproven',
        parsed.success ? undefined : parsed.error,
      );
      continue;
    }
    try {
      if ((await realpath(row.pm2_env.pm_cwd)) !== (await realpath(generation.boot.cwd)))
        throw new Error('Predecessor cwd differs');
      if (generation.sha !== input.context.sha)
        await readAuthenticatedPm2PredecessorForContext(input.context, name, generation);
      const observation = await observeProcessInstance(row.pid);
      if (observation.state !== 'observed')
        throw new Error('Native process instance unavailable', {
          cause: observation.cause,
        });
      record.instance = observation.instance;
      const owner = await probeProcessOwner(row.pid, observation.instance);
      if (owner.identity !== 'matched' || owner.liveness !== 'alive')
        throw new Error('Native predecessor identity unavailable', {
          cause: owner.cause,
        });
    } catch (cause) {
      refuse('pm2-predecessor-stop-timeout-instance-unproven', cause);
      continue;
    }
    if (record.effectiveTimeoutMs === null) {
      refuse('pm2-predecessor-stop-timeout-unproven');
      continue;
    }
    if (record.effectiveTimeoutMs < required) {
      refuse('pm2-predecessor-stop-timeout-insufficient');
      continue;
    }
    record.verdict = 'accepted';
    admitted[name] = row;
  }
  const failure = failures[0];
  if (failure) throw failure;
  return admitted;
}

/** Re-read after lifecycle/checkpoint callbacks and immediately before mutation. No timeout is written. */
export async function assertPm2PredecessorStopTimeoutsUnchanged(input: {
  context: ReleaseProcessContext;
  rows: Readonly<Record<string, Pm2StopRow>>;
  evidence: ProcessPredecessorStopTimeout[];
}): Promise<void> {
  if (!Object.keys(input.rows).length) return;
  let apps: Pm2App[];
  try {
    apps = await readApps(input.context.project);
  } catch (cause) {
    for (const record of input.evidence) {
      if (!input.rows[record.name]) continue;
      record.verdict = 'refused';
      record.refusal = 'pm2-predecessor-stop-timeout-readback-unavailable';
    }
    throw new Error(
      `pm2-predecessor-stop-timeout-readback-unavailable: ${Object.keys(input.rows).join(', ')}`,
      { cause },
    );
  }
  for (const [name, expected] of Object.entries(input.rows)) {
    const record = input.evidence.find((entry) => entry.name === name);
    const current = safeParsePm2StopRow(apps.find((entry) => entry.name === name));
    const owner = record?.instance
      ? await probeProcessOwner(expected.pid, record.instance)
      : undefined;
    if (
      !current.success ||
      current.data.pid !== expected.pid ||
      current.data.pm2_env.status !== 'online' ||
      stopInstanceDigest(current.data) !== stopInstanceDigest(expected) ||
      owner?.identity !== 'matched' ||
      owner.liveness !== 'alive'
    ) {
      if (record) {
        record.verdict = 'refused';
        record.refusal = 'pm2-predecessor-stop-timeout-readback-changed';
      }
      throw new Error(`pm2-predecessor-stop-timeout-readback-changed: ${name}`, {
        cause: current.success ? owner?.cause : current.error,
      });
    }
  }
}
