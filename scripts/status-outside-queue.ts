import { readNodeRunPolicy } from '../packages/sdk/release/src/node/run-policy.ts';
import {
  describeOutsideQueue,
  measureOutsideQueue,
  type OutsideQueueEntry,
  readOutsideQueuePolicy,
} from '../packages/sdk/release/src/run/outside-queue.ts';
import type { Line } from './status-line.ts';

/**
 * Heavy work on this node that holds no place in its queue, named with its PIDs.
 *
 * Red, not a note: a run in the queue meets it only as its own timeouts, and the person reading the
 * failure then looks for the cause in the code.
 */
export async function outsideQueueLine(
  input: { measure?: typeof measureOutsideQueue } = {},
): Promise<Line> {
  const subject = 'outside the queue';
  const node = await readNodeRunPolicy();
  if (node === null)
    return {
      subject,
      state: 'ok',
      detail: 'this node declares no run policy, so it keeps no queue',
    };
  const slice = node.policy.placement?.slice;
  const policy = await readOutsideQueuePolicy(node.policyDirectory);
  if (!slice || policy === null)
    return {
      subject,
      state: 'unknown',
      detail: `this node declares no ${slice ? 'outside-queue.json' : 'run placement slice'}, so heavy work outside its queue is not measured`,
    };
  const found: OutsideQueueEntry[] = await (input.measure ?? measureOutsideQueue)({
    policy,
    slice,
  });
  return found.length === 0
    ? {
        subject,
        state: 'ok',
        detail: `nothing above ${policy.cpuPercent}% CPU over ${policy.windowSeconds} s outside a run place`,
      }
    : { subject, state: 'bad', detail: describeOutsideQueue(found).join(' | ') };
}
