import type { HostAppsDriver } from './driver-contract.ts';
import type { HostAppsReadOptions } from './read-options.ts';

type Observer<T> = (name: string) => Promise<T>;

export interface HostAppsSnapshotObservers {
  observeSystemd: Observer<Awaited<ReturnType<HostAppsDriver['observe']>>>;
}

/** The batch observation, read once; a failed batch refuses every unit it was asked about. */
export async function batchSnapshotObservers(
  { driver }: { driver: HostAppsDriver },
  targets: { systemdUnits: Set<string> },
  options: HostAppsReadOptions,
): Promise<HostAppsSnapshotObservers> {
  /* A failed batch is `null`, and the failure that made it so is kept to be the cause of each refusal below. */
  const batchFailures: { systemd?: unknown } = {};
  const systemdBatch = await driver
    .observeMany?.([...targets.systemdUnits], options)
    .catch((cause: unknown) => {
      batchFailures.systemd = cause;
      return null;
    });
  options.signal?.throwIfAborted();
  return {
    observeSystemd: async (unit) => {
      if (systemdBatch === null)
        throw new Error('systemd batch observation failed', {
          cause: batchFailures.systemd,
        });
      const observed = systemdBatch?.get(unit);
      if (systemdBatch && !observed) {
        throw new Error('systemd batch omitted a declared unit');
      }
      return observed ?? driver.observe(unit, options);
    },
  };
}
