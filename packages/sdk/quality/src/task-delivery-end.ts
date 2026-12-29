import { passportProjectOf } from '../../release/src/product/passport-project.ts';
import { deliveryClock, describeDeliveries } from '../../release/src/run/delivery-cli.ts';
import {
  endDelivery,
  openDeliveries,
  readNodeDeliveries,
} from '../../release/src/run/delivery-store.ts';
import type { StampEnvironment } from './document-stamp-zone.ts';
import type { TaskDelivery } from './task-delivery.ts';

/** How many deliveries of a product stand beside each other when one ends. */
const SHOWN_DELIVERIES = 5;

/** The delivery that was under way ends with what its installer said; nothing is said when none was. */
export async function endOpenDelivery(
  io: {
    readonly cwd: string;
    readonly environment: StampEnvironment;
    readonly progressRoot?: string;
  },
  said: TaskDelivery,
): Promise<string[]> {
  const { product, machine, build, installedAt } = said;
  const node = io.progressRoot === undefined ? {} : { progressRoot: io.progressRoot };
  try {
    const project = await passportProjectOf(io.cwd);
    if (project === null) return [];
    const open = await openDeliveries({ project, product }, node);
    if (open.length === 0) return [];
    const mine = open.find((delivery) => delivery.machine === machine);
    if (mine === undefined)
      return [
        `the open delivery of ${product} is to ${open.map((delivery) => delivery.machine).join(' and ')} and not to ${machine}; it was not ended`,
      ];
    const clock = await deliveryClock(io.environment);
    await endDelivery(
      mine,
      { state: 'installed', at: new Date(installedAt), build },
      node,
    );
    const ended = await readNodeDeliveries({ ...node, project, product, machine });
    return describeDeliveries(ended.deliveries.slice(0, SHOWN_DELIVERIES), clock);
  } catch (error) {
    return [
      `the open delivery of ${product} was not ended: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}
