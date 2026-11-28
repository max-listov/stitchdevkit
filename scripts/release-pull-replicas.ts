import { createWireClient, type WireClient } from '@stitchwire/client';
import { parseJsonOrNull } from 'stitchdevkit';
import { z } from 'zod';
import { createFittingWireClient } from '../packages/sdk/release/src/node/service/wire-client-socket.ts';
import { NODE_STATE_LOCK_WAIT_MS } from '../packages/sdk/release/src/node/state-lock.ts';
import {
  type NodeUpdateBusyHolder,
  NodeUpdateResultSchema,
} from '../packages/sdk/release/src/node/update/contract.ts';
import type { NodeOwnerSourceApproval } from '../packages/sdk/release/src/node/update/owner-source-identity.ts';

function formatBusyHolder(holder: NodeUpdateBusyHolder | null | undefined): string {
  return holder ? ` (pid ${holder.pid}, acquired ${holder.acquiredAt})` : '';
}

/**
 * What the node's updater printed, for a refusal to carry: its result when the last line is one
 * (status, stage and detail), the line itself otherwise, `nothing` when it printed nothing. The
 * updater prints its JSON result on a failure too, so this is where the node's own reason is.
 */
function whatTheNodeSaid(stdout: string): string {
  const last = stdout.trim().split('\n').at(-1)?.trim() ?? '';
  if (last === '') return 'nothing';
  const parsed = NodeUpdateResultSchema.safeParse(parseJsonOrNull(last));
  if (!parsed.success) return last.length > 400 ? `${last.slice(0, 400)}…` : last;
  const result = parsed.data;
  /*
   * A node answers a failed apply with a machine word and keeps the cause to itself: the
   * publisher has no file access there, so the answer says where an operator of the node reads it.
   * The record is written by the version the node was on, and one before 0.266.1 keeps a single
   * file that its next failure replaces.
   */
  const holder = result.status === 'busy' ? formatBusyHolder(result.busyHolder) : '';
  return `${result.status} at ${result.stage}: ${result.detail}${holder}${result.status === 'failed' && result.mode === 'apply' ? ' (the cause is on that node, under its state root: a file in node-update-failures/, or node-update-failure.log when the node was older than 0.266.1)' : ''}`;
}

/** A roaming node pulls through its installed updater; the publisher has no shell or file access. */
export const PullReplicasSchema = z.strictObject({
  socketPath: z
    .string()
    .startsWith('/')
    .refine((value) => !/[\0\r\n]/.test(value)),
  /*
   * How long the publisher waits for a node to update itself. A deadline shorter than the update
   * reports a node that did update as refused. The Wire client waits at most fifteen minutes and
   * is given ten seconds more than the call, which bounds the call at 890 seconds.
   */
  timeoutMs: z.number().int().min(1000).max(890_000),
  nodes: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/))
    .min(1)
    .max(32)
    .refine((nodes) => new Set(nodes).size === nodes.length, {
      error: 'pull replica nodes must be unique',
    }),
});

export type PullReplicaOutcome = {
  label: string;
  status: 'current' | 'updated' | 'deferred' | 'failed';
  detail: string;
  update?: string;
};

type UpdateCaller = Pick<WireClient, 'call'>;
/** The installed Wire protocol refuses shorter command lifetimes. */
const MIN_CALL_TIMEOUT_MS = 1000;
/** A roaming node drops its link mid-call; the updater is idempotent, so the call is asked again. */
const TRANSPORT_RETRY_WAIT_MS = 5000;

class PullReplicaDeadlineError extends Error {
  constructor() {
    super('node-update-deadline');
    this.name = 'PullReplicaDeadlineError';
  }
}

type DeadlineReason =
  | { reason: 'expired' }
  | { reason: 'below-minimum'; remaining: number };

/**
 * A node answers `busy` only after waiting for its update lock (`NODE_STATE_LOCK_WAIT_MS`). A call
 * that had longer than that wait, and a few seconds to start the updater, and still ended without
 * an answer is a node that took the lock and was updating, not one that stayed busy.
 */
const BUSY_ANSWER_MARGIN_MS = 5_000;

/** How the last call of the loop ended, and how much of the deadline it was given. */
type LastCall = {
  ended: 'busy' | 'transport' | 'unanswered' | 'timeout' | 'other';
  budgetMs: number;
};

function formatDeadlineDetail(
  input: DeadlineReason & {
    timeoutMs: number;
    busyCount: number;
    lastBusyHolder: NodeUpdateBusyHolder | null;
    transportCount: number;
    lostLink: string;
    lastCall: LastCall | null;
  },
): string {
  const holder = input.lastBusyHolder
    ? `, last held by pid ${input.lastBusyHolder.pid} since ${input.lastBusyHolder.acquiredAt}`
    : '';
  const busyWord = input.busyCount === 1 ? 'response' : 'responses';
  const busy = `${input.busyCount} node-update-busy ${busyWord}${holder}`;
  const transportWord = input.transportCount === 1 ? 'failure' : 'failures';
  const transport = `${input.transportCount} transport ${transportWord}`;
  const accepted =
    input.lastCall !== null &&
    (input.lastCall.ended === 'unanswered' || input.lastCall.ended === 'timeout') &&
    input.lastCall.budgetMs >= NODE_STATE_LOCK_WAIT_MS + BUSY_ANSWER_MARGIN_MS;
  if (input.busyCount > 0 && accepted && input.lastCall !== null)
    return `node-update-deadline: after ${input.transportCount > 0 ? `${busy} and ${transport}` : busy}, the node accepted the update and did not finish within the remaining ${input.lastCall.budgetMs} ms of the ${input.timeoutMs} ms deadline${input.lostLink}`;
  if (input.busyCount > 0 && input.transportCount === 0)
    return `node-update-deadline: node stayed busy with another update for the full ${input.timeoutMs} ms deadline: ${busy}`;
  if (input.busyCount > 0 && input.transportCount > 0)
    return `node-update-deadline: deadline ${input.timeoutMs} ms expired after ${busy} and ${transport}${input.lostLink}`;
  if (input.reason === 'below-minimum')
    return `node-update-deadline: ${input.remaining} ms remain, below Wire's ${MIN_CALL_TIMEOUT_MS} ms minimum; the frozen release is unproven${input.lostLink}`;
  return `node-update-deadline: deadline ${input.timeoutMs} ms expired before the frozen release was verified${input.lostLink}`;
}

export async function updatePullReplica(input: {
  node: string;
  timeoutMs: number;
  approval: Pick<NodeOwnerSourceApproval, 'version' | 'releaseDigest'>;
  client: UpdateCaller;
  /** The clock and wait share the same deadline in deterministic contention controls. */
  now?: () => number;
  wait?: (ms: number) => Promise<unknown>;
}): Promise<PullReplicaOutcome> {
  const label = input.node;
  const failed = (detail: string): PullReplicaOutcome => ({
    label,
    status: 'failed',
    detail,
  });
  const now = input.now ?? (() => performance.now());
  const started = now();
  const took = () => `${Math.round((now() - started) / 1000)} s`;
  const controller = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    deadlineTimer = setTimeout(() => {
      const error = new PullReplicaDeadlineError();
      controller.abort(error);
      reject(error);
    }, input.timeoutMs);
  });
  let lostLink = '';
  let busyCount = 0;
  let lastBusyHolder: NodeUpdateBusyHolder | null = null;
  let transportCount = 0;
  let lastCall: LastCall | null = null;
  const deadlineDetail = (cause: DeadlineReason) =>
    formatDeadlineDetail({
      ...cause,
      timeoutMs: input.timeoutMs,
      busyCount,
      lastBusyHolder,
      transportCount,
      lostLink,
      lastCall,
    });
  try {
    while (true) {
      const remaining = input.timeoutMs - Math.floor(now() - started);
      if (remaining < MIN_CALL_TIMEOUT_MS)
        return failed(deadlineDetail({ reason: 'below-minimum', remaining }));
      const call: LastCall = { ended: 'unanswered', budgetMs: remaining };
      lastCall = call;
      const answer = await Promise.race([
        input.client.call(
          { to: input.node, argv: ['devkit-update'], timeoutMs: remaining },
          { signal: controller.signal },
        ),
        deadline,
      ]);
      if (
        answer.failure === 'none' &&
        answer.refusal === 'none' &&
        !answer.truncated &&
        answer.from === input.node &&
        answer.code === 4
      ) {
        const busy = NodeUpdateResultSchema.safeParse(
          parseJsonOrNull(answer.stdout.trim().split('\n').at(-1) ?? ''),
        );
        if (
          busy.success &&
          busy.data.mode === 'apply' &&
          busy.data.status === 'busy' &&
          busy.data.stage === 'preflight' &&
          busy.data.detail === 'node-update-busy' &&
          busy.data.selfVerification === 'not-run' &&
          busy.data.proof === null
        ) {
          call.ended = 'busy';
          busyCount += 1;
          if (busy.data.busyHolder) lastBusyHolder = busy.data.busyHolder;
          if (now() - started >= input.timeoutMs)
            return failed(deadlineDetail({ reason: 'expired' }));
          const waitMs = Math.min(250, input.timeoutMs - (now() - started));
          if (waitMs > 0)
            await Promise.race([(input.wait ?? Bun.sleep)(waitMs), deadline]);
          continue;
        }
      }
      if (answer.failure === 'transport' && answer.refusal === 'none') {
        call.ended = 'transport';
        transportCount += 1;
        lostLink = `; last link failure: ${answer.detail}`;
        if (now() - started >= input.timeoutMs)
          return failed(deadlineDetail({ reason: 'expired' }));
        const waitMs = Math.min(
          TRANSPORT_RETRY_WAIT_MS,
          input.timeoutMs - (now() - started),
        );
        if (waitMs > 0) await Promise.race([(input.wait ?? Bun.sleep)(waitMs), deadline]);
        continue;
      }
      call.ended =
        answer.failure === 'timeout' &&
        answer.refusal === 'none' &&
        answer.transportCause === null
          ? 'timeout'
          : 'other';
      if (call.ended === 'timeout' && busyCount > 0)
        return failed(deadlineDetail({ reason: 'expired' }));
      if (now() - started >= input.timeoutMs)
        return failed(deadlineDetail({ reason: 'expired' }));
      if (answer.failure === 'offline' && answer.refusal === 'none' && !answer.truncated)
        return {
          label,
          status: 'deferred',
          detail: `offline: ${answer.detail}; the node's scheduled updater must catch up when online`,
        };
      if (
        answer.failure !== 'none' ||
        answer.refusal !== 'none' ||
        answer.truncated ||
        answer.code !== 0 ||
        answer.from !== input.node
      )
        return failed(
          `Wire update refused after ${took()} (deadline ${Math.round(input.timeoutMs / 1000)} s): ${answer.failure}/${answer.refusal}, exit ${answer.code}, truncated ${answer.truncated}: ${answer.detail}; ${answer.stderr}; node said: ${whatTheNodeSaid(answer.stdout)}`,
        );
      const update = NodeUpdateResultSchema.parse(
        JSON.parse(answer.stdout.trim().split('\n').at(-1) ?? ''),
      );
      const expected = input.approval;
      if (
        update.mode !== 'apply' ||
        !['updated', 'current'].includes(update.status) ||
        update.selfVerification !== 'verified' ||
        update.target?.version !== expected.version ||
        update.target.releaseDigest !== expected.releaseDigest ||
        update.available?.version !== expected.version ||
        update.available.releaseDigest !== expected.releaseDigest ||
        update.observedVersion !== expected.version ||
        update.proof?.version !== expected.version ||
        update.proof.planeVersion !== expected.version ||
        update.proof.available?.version !== expected.version ||
        update.proof.available.releaseDigest !== expected.releaseDigest ||
        update.proof.inventory.outcome !== 'ok' ||
        update.proof.inventory.errors !== 0
      )
        return failed(
          `node updater did not verify the frozen release ${expected.version}/${expected.releaseDigest}: ${update.status}; ${update.detail}`,
        );
      return {
        label,
        status: update.status === 'current' ? 'current' : 'updated',
        detail: `${update.detail} in ${took()}`,
        update: JSON.stringify(update),
      };
    }
  } catch (cause) {
    if (cause instanceof PullReplicaDeadlineError)
      return failed(deadlineDetail({ reason: 'expired' }));
    return failed(
      `pull replica update unproven: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  } finally {
    clearTimeout(deadlineTimer);
  }
}

export async function updatePullReplicas(input: {
  declaration: z.infer<typeof PullReplicasSchema>;
  approval: NodeOwnerSourceApproval;
  client?: UpdateCaller;
}): Promise<PullReplicaOutcome[]> {
  const declaration = PullReplicasSchema.parse(input.declaration);
  const owned = input.client
    ? null
    : await createFittingWireClient(
        {
          socketPath: declaration.socketPath,
          timeoutMs: declaration.timeoutMs + 10_000,
          maxResponseBytes: 1024 * 1024,
        },
        'release-pull-replicas',
        createWireClient,
      );
  const client = input.client ?? owned;
  if (!client) throw new Error('pull replica transport unavailable');
  try {
    return await Promise.all(
      declaration.nodes.map((node) =>
        updatePullReplica({
          node,
          timeoutMs: declaration.timeoutMs,
          approval: input.approval,
          client,
        }),
      ),
    );
  } finally {
    owned?.close();
  }
}
