import type { HostAppsDriver } from './driver-contract.ts';
import type { HostAppsPm2Observer } from './pm2/contract.ts';
import type { HostAppsReadOptions } from './read-options.ts';

type Observer<T> = (name: string) => Promise<T>;

export interface HostAppsSnapshotObservers {
  observeSystemd: Observer<Awaited<ReturnType<HostAppsDriver['observe']>>>;
  observePm2: Observer<Awaited<ReturnType<HostAppsPm2Observer['observe']>>>;
}

/** The two batch observations, each read once; a failed batch refuses every unit it was asked about. */
export async function batchSnapshotObservers(
  {
    driver,
    pm2Observer,
  }: { driver: HostAppsDriver; pm2Observer: HostAppsPm2Observer | undefined },
  targets: { systemdUnits: Set<string>; pm2Names: Set<string> },
  options: HostAppsReadOptions,
): Promise<HostAppsSnapshotObservers> {
  /* A failed batch is `null`, and the failure that made it so is kept to be the cause of each refusal below. */
  const batchFailures: { systemd?: unknown; pm2?: unknown } = {};
  const [systemdBatch, pm2Batch] = await Promise.all([
    driver.observeMany?.([...targets.systemdUnits], options).catch((cause: unknown) => {
      batchFailures.systemd = cause;
      return null;
    }),
    pm2Observer?.observeMany?.([...targets.pm2Names], options).catch((cause: unknown) => {
      batchFailures.pm2 = cause;
      return null;
    }),
  ]);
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
    observePm2: async (processName) => {
      if (pm2Batch === null)
        throw new Error('PM2 batch observation failed', { cause: batchFailures.pm2 });
      const observed = pm2Batch?.get(processName);
      if (pm2Batch && !observed) throw new Error('PM2 batch omitted a declared process');
      if (observed) return observed;
      if (!pm2Observer) throw new Error('PM2 observer is not configured');
      return pm2Observer.observe(processName, options);
    },
  };
}
