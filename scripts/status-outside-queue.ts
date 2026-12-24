import { describeOutsideQueue } from '../packages/sdk/release/src/run/outside-queue.ts';
import { resolveNodeOutsideQueue } from '../packages/sdk/release/src/run/outside-queue-node.ts';
import type { Line } from './status-line.ts';

/**
 * Heavy work on this node that holds no place in its queue, named with its PIDs.
 *
 * Red, not a note: a run in the queue meets it only as its own timeouts, and the person reading the
 * failure then looks for the cause in the code.
 */
export async function outsideQueueLine(): Promise<Line> {
  const subject = 'outside the queue';
  const node = await resolveNodeOutsideQueue();
  if (node.status === 'no-queue')
    return {
      subject,
      state: 'ok',
      detail: 'this node declares no run policy, so it keeps no queue',
    };
  if (node.status === 'not-declared')
    return {
      subject,
      state: 'unknown',
      detail: `this node declares no ${node.missing}, so heavy work outside its queue is not measured`,
    };
  const found = await node.measure();
  return found.length === 0
    ? {
        subject,
        state: 'ok',
        detail: `nothing above ${node.policy.cpuPercent}% CPU over ${node.policy.windowSeconds} s outside a run place`,
      }
    : { subject, state: 'bad', detail: describeOutsideQueue(found).join(' | ') };
}
