import { probeProcessOwner } from 'stitchkit/process';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import type { ReleaseProcessSnapshot } from '../process/process-binding.ts';
import { sameInstance } from '../process/process-binding.ts';
import { RuntimeGenerationSchema } from '../runtime/generation-contract.ts';
import {
  type Pm2PredecessorReplacementProbe,
  Pm2PredecessorReplacementProbeSchema,
  type Pm2PredecessorReplacementRequest,
  Pm2PredecessorReplacementRequestSchema,
} from '../supervisor/pm2-predecessor-replacement-contract.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { capturePm2PredecessorResources } from './pm2-predecessor-resources.ts';
import { probePm2ReplacementResources } from './pm2-replacement-probe.ts';
import {
  type Pm2StopRow,
  parsePm2StopRow,
  stopInstanceDigest,
} from './pm2-stop-instance.ts';
import { readAuthenticatedPm2PredecessorForContext } from './pm2-stop-policy.ts';

async function assertGeneration(
  context: ReleaseProcessContext,
  request: Pick<
    Pm2PredecessorReplacementRequest,
    'processName' | 'sha' | 'generationDigest'
  >,
  snapshot: ReleaseProcessSnapshot | undefined,
) {
  const generation = snapshot?.runtimeGeneration;
  if (
    context.project.processSupervisor.id !== 'pm2' ||
    !generation ||
    !snapshot?.definitionCanonical ||
    snapshot.status !== 'online' ||
    snapshot.pid <= 0 ||
    generation.sha !== request.sha ||
    generation.digest !== request.generationDigest ||
    generation.stateRoot !== context.stateRoot ||
    generation.process.name !== request.processName ||
    generation.releaseRoot !== snapshot.releaseRoot ||
    generation.sha !== snapshot.releaseSha ||
    generation.sha === context.sha
  )
    throw new Error(
      `pm2-predecessor-replacement-generation-mismatch: ${request.processName}`,
    );
  await readAuthenticatedPm2PredecessorForContext(
    context,
    request.processName,
    RuntimeGenerationSchema.parse(generation),
  );
}

/** Capture the actual native lifetime and authenticated bytes, never a historical PID from a report. */
export async function capturePm2PredecessorReplacement(
  context: ReleaseProcessContext,
  input: Pick<
    Pm2PredecessorReplacementRequest,
    'processName' | 'sha' | 'generationDigest' | 'reason'
  >,
): Promise<Pm2PredecessorReplacementRequest> {
  const apps = await readApps(context.project);
  const snapshot = (await snapshots(context, apps))[input.processName];
  await assertGeneration(context, input, snapshot);
  const row = parsePm2StopRow(apps.find((app) => app.name === input.processName));
  const resources = await capturePm2PredecessorResources(row.pid);
  return Pm2PredecessorReplacementRequestSchema.parse({
    ...input,
    candidateSha: context.sha,
    pid: row.pid,
    instance: resources.leader.instance,
    instanceDigest: stopInstanceDigest(row),
    acceptsDisruptiveInterruption: true,
  });
}

/** Refuse all mismatches before any predecessor is stopped. The grant never applies to rollback. */
export async function resolvePm2PredecessorReplacements(input: {
  context: ReleaseProcessContext;
  activation: ReleaseProcessActivationInput;
  snapshots: Readonly<Record<string, ReleaseProcessSnapshot>>;
  rows: Readonly<Record<string, Pm2StopRow>>;
  probe?: Pm2PredecessorReplacementProbe;
}): Promise<Record<string, Pm2PredecessorReplacementRequest>> {
  const requests = input.activation.predecessorReplacements ?? [];
  if (!requests.length) return {};
  if (
    !input.probe ||
    !input.activation.checkpoint ||
    input.context.activation?.purpose !== 'activation' ||
    input.context.activation.sha !== input.context.sha ||
    input.activation.targetBindingStrategy !== 'disruptive' ||
    input.activation.sameRelease
  )
    throw new Error('pm2-predecessor-replacement-scope-unproven');
  Pm2PredecessorReplacementProbeSchema.parse(input.probe);
  const result: Record<string, Pm2PredecessorReplacementRequest> = {};
  for (const raw of requests) {
    const request = Pm2PredecessorReplacementRequestSchema.parse(raw);
    const name = request.processName;
    const current = input.snapshots[name];
    const before = input.activation.before[name];
    const row = input.rows[name];
    if (
      result[name] ||
      request.candidateSha !== input.context.sha ||
      input.activation.actions[name] !== 'reconcile' ||
      !input.activation.selectedProcesses.includes(name) ||
      !current ||
      !before ||
      !sameInstance(before, current) ||
      !row ||
      row.pid !== request.pid ||
      stopInstanceDigest(row) !== request.instanceDigest
    )
      throw new Error(`pm2-predecessor-replacement-instance-mismatch: ${name}`);
    await assertGeneration(input.context, request, current);
    const owner = await probeProcessOwner(request.pid, request.instance);
    if (owner.identity !== 'matched' || owner.liveness !== 'alive')
      throw new Error(`pm2-predecessor-replacement-native-mismatch: ${name}`, {
        cause: owner.cause,
      });
    // Check every consumer predicate before the first wave can stop an unrelated dependency.
    await probePm2ReplacementResources({
      context: input.context,
      request,
      probe: input.probe,
      phase: 'before-stop',
    });
    result[name] = request;
  }
  return result;
}
