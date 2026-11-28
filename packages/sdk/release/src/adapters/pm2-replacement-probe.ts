import path from 'node:path';
import { probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { getReleaseProcessEnvironment } from '../contract/environment.ts';
import { runStageCommand } from '../engine/command.ts';
import { probeLocalPort } from '../node/local-port-ownership.ts';
import {
  type Pm2PredecessorReplacementEvidence,
  type Pm2PredecessorReplacementProbe,
  Pm2PredecessorReplacementProbeSchema,
  type Pm2PredecessorReplacementRequest,
} from '../supervisor/pm2-predecessor-replacement-contract.ts';
import {
  assertPm2PredecessorResourcesReleased,
  assertPm2PredecessorResourcesStillReleased,
  capturePm2PredecessorResources,
} from './pm2-predecessor-resources.ts';
import { type Pm2StopRow, stopInstanceDigest } from './pm2-stop-instance.ts';

const ClearResourceVerdictSchema = z.strictObject({ status: z.literal('clear') });

/** Replacement also requires the predecessor's ports available before starting a successor. */
export async function assertPm2ReplacementResourcesReleased(
  evidence: Pm2PredecessorReplacementEvidence,
) {
  const { resources, released } = evidence;
  if (!released) throw new Error('pm2-predecessor-replacement-closure-unproven');
  await assertPm2PredecessorResourcesStillReleased(
    resources,
    released,
    canonicalDigest(evidence.attempt),
  );
  for (const port of new Set(resources.listeners.map((listener) => listener.port)))
    if ((await probeLocalPort(port)) !== 'free')
      throw new Error('pm2-predecessor-replacement-port-still-listening');
}

export async function probePm2ReplacementResources(input: {
  context: ReleaseProcessContext;
  request: Pm2PredecessorReplacementRequest;
  probe: Pm2PredecessorReplacementProbe;
  phase: 'before-stop' | 'after-stop';
}) {
  const probe = Pm2PredecessorReplacementProbeSchema.parse(input.probe);
  const output = await runStageCommand({
    command: probe.command.executable,
    args: [
      ...probe.command.args,
      '--phase',
      input.phase,
      '--process',
      input.request.processName,
    ],
    cwd: path.resolve(input.context.releaseRoot, probe.command.cwd ?? '.'),
    env: getReleaseProcessEnvironment(input.context.project, input.context),
    descendants: 'terminate-after-leader',
    timeoutMs: probe.timeoutMs,
    output: { capture: { maxBytes: 65536 }, exit: 'require-zero' },
  });
  ClearResourceVerdictSchema.parse(JSON.parse(output.stdout));
}

export async function preparePm2PredecessorReplacement(input: {
  context: ReleaseProcessContext;
  request: Pm2PredecessorReplacementRequest;
  probe: Pm2PredecessorReplacementProbe;
  before: Pm2StopRow;
}): Promise<Pm2PredecessorReplacementEvidence> {
  const attempt = input.context.activation;
  if (
    attempt?.purpose !== 'activation' ||
    input.before.pid !== input.request.pid ||
    stopInstanceDigest(input.before) !== input.request.instanceDigest
  )
    throw new Error('pm2-predecessor-replacement-capture-mismatch');
  const resources = await capturePm2PredecessorResources(input.before.pid);
  if (canonicalJson(resources.leader.instance) !== canonicalJson(input.request.instance))
    throw new Error('pm2-predecessor-replacement-native-mismatch');
  await probePm2ReplacementResources({ ...input, phase: 'before-stop' });
  // A read-only consumer probe is not allowed to replace the captured process.
  const owner = await probeProcessOwner(input.request.pid, input.request.instance);
  if (owner.identity !== 'matched' || owner.liveness !== 'alive')
    throw new Error('pm2-predecessor-replacement-native-mismatch');
  return {
    request: input.request,
    attempt,
    resources,
    probeId: input.probe.id,
    checkedBeforeAt: new Date().toISOString(),
  };
}

export async function assertPm2PredecessorReplacementReleased(input: {
  context: ReleaseProcessContext;
  evidence: Pm2PredecessorReplacementEvidence;
  probe: Pm2PredecessorReplacementProbe;
}) {
  if (input.probe.id !== input.evidence.probeId)
    throw new Error('pm2-predecessor-replacement-probe-mismatch');
  input.evidence.released = await assertPm2PredecessorResourcesReleased(
    input.evidence.resources,
    {},
    canonicalDigest(input.evidence.attempt),
  );
  await assertPm2ReplacementResourcesReleased(input.evidence);
  await probePm2ReplacementResources({
    context: input.context,
    request: input.evidence.request,
    probe: input.probe,
    phase: 'after-stop',
  });
  await assertPm2ReplacementResourcesReleased(input.evidence);
  input.evidence.checkedAfterAt = new Date().toISOString();
}
