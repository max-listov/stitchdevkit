import path from 'node:path';
import type { z } from 'zod';
import { NODE_RUN_ENVELOPE_FILE, NodeRunEnvelopeFileSchema } from '../run-policy.ts';
import { judgeNodePolicyText } from './judge.ts';
import { parseNodePolicyDocument } from './parse-document.ts';
import { installNodePolicyFile, readOptionalPolicyText } from './policy.ts';

export interface NodePolicySetPatch {
  memoryMb?: number;
  concurrentRuns?: number;
  cpuPercent?: number;
  scratchMb?: number;
  slice?: string;
  slicePercent?: number;
}

export interface NodePolicySetRequest {
  to: string;
  layout: string;
  historyDir: string | null;
  check: boolean;
  patch: NodePolicySetPatch;
}

function patchEnvelopeDocument(
  existing: z.infer<typeof NodeRunEnvelopeFileSchema>,
  patch: NodePolicySetPatch,
) {
  const budget = { ...existing.policy.budget };
  if (patch.memoryMb !== undefined) budget.memoryMb = patch.memoryMb;
  if (patch.cpuPercent !== undefined) budget.cpuPercent = patch.cpuPercent;
  if (patch.scratchMb !== undefined) budget.scratchMb = patch.scratchMb;
  const policy = { ...existing.policy, budget };
  if (patch.concurrentRuns !== undefined) policy.concurrentRuns = patch.concurrentRuns;
  const systemManager = 'system';
  const placement: z.infer<typeof NodeRunEnvelopeFileSchema>['policy']['placement'] =
    existing.policy.placement !== undefined
      ? { ...existing.policy.placement }
      : patch.slice !== undefined
        ? { manager: systemManager, slice: patch.slice }
        : undefined;
  if (placement !== undefined) {
    if (patch.slice !== undefined) placement.slice = patch.slice;
    if (patch.slicePercent !== undefined) placement.slicePercent = patch.slicePercent;
    policy.placement = placement;
  }
  return { schema: existing.schema, policy };
}

/** Update numeric or slice fields in the machine's `run-envelope.json`, judging before any write. */
export async function setRunEnvelopePolicy(
  request: NodePolicySetRequest,
  deps: { now?: () => Date } = {},
): Promise<{ exitCode: number; lines: string[] }> {
  const target = path.join(request.to, NODE_RUN_ENVELOPE_FILE);
  const currentText = await readOptionalPolicyText(target);
  const refusedNote = `node-policy-refused: nothing was written to ${request.to}`;
  if (currentText === null) {
    return {
      exitCode: 1,
      lines: [
        `run-envelope-absent: ${target} does not exist; create a candidate file and run \`node-policy write --file <path>\` first`,
      ],
    };
  }
  const parsed = parseNodePolicyDocument(
    currentText,
    NodeRunEnvelopeFileSchema,
    'run-envelope-unreadable',
    'node-run-envelope/v2',
    target,
  );
  if (!parsed.ok) return { exitCode: 1, lines: [parsed.refused.said, refusedNote] };
  const nextDoc = patchEnvelopeDocument(parsed.data, request.patch);
  const nextText = `${JSON.stringify(nextDoc, null, 2)}\n`;
  const verdict = await judgeNodePolicyText(
    NODE_RUN_ENVELOPE_FILE,
    nextText,
    request.layout,
    {},
  );
  const lines = [`${NODE_RUN_ENVELOPE_FILE}: ${verdict.said}`];
  if (verdict.verdict === 'refused')
    return { exitCode: 1, lines: [...lines, refusedNote] };
  if (currentText === nextText) {
    return { exitCode: 0, lines: [...lines, `${target}: unchanged`] };
  }
  if (request.check) {
    return {
      exitCode: 0,
      lines: [...lines, `${target}: differs; set without --check would update ${target}`],
    };
  }
  const now = (deps.now ?? (() => new Date()))();
  const written = await installNodePolicyFile(
    { name: NODE_RUN_ENVELOPE_FILE, sourcePath: target, text: nextText, ...verdict },
    request.to,
    request.historyDir,
    now,
    'node-policy set',
  );
  return { exitCode: 0, lines: [...lines, ...written] };
}
