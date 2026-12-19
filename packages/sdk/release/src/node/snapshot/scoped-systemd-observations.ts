import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../../host-apps/driver-contract.ts';
import type { HostAppsReadOptions } from '../../host-apps/read-options.ts';

/**
 * Shares live `systemd` unit observations across one `node-snapshot-read` assembly so the
 * host-apps snapshot, the `apps` section, the `stands` roles and their boot-start flags read
 * systemd once per snapshot instead of spawning `systemctl show` four times for the same units.
 *
 * Calls outside `runScoped` bypass the memo completely, so standalone reads, restarts and health
 * checks keep their own fresh observations and concurrent snapshots never share mutable state.
 */
export function createScopedHostAppsDriver(base: HostAppsDriver): {
  driver: HostAppsDriver;
  runScoped<T>(
    fn: (observed: ReadonlyMap<string, HostAppsSystemdObservation>) => Promise<T>,
  ): Promise<T>;
} {
  const scope = new AsyncLocalStorage<Map<string, HostAppsSystemdObservation>>();

  async function observe(
    unit: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsSystemdObservation> {
    const held = scope.getStore();
    const cached = held?.get(unit);
    if (cached !== undefined) return cached;
    const observation = await base.observe(unit, options);
    held?.set(unit, observation);
    return observation;
  }

  async function observeMany(
    units: readonly string[],
    options?: HostAppsReadOptions,
  ): Promise<ReadonlyMap<string, HostAppsSystemdObservation>> {
    const held = scope.getStore();
    if (held === undefined) {
      if (base.observeMany) return base.observeMany(units, options);
      const out = new Map<string, HostAppsSystemdObservation>();
      for (const unit of new Set(units)) out.set(unit, await base.observe(unit, options));
      return out;
    }
    const unique = [...new Set(units)];
    const missing = unique.filter((unit) => !held.has(unit));
    if (missing.length > 0) {
      if (base.observeMany) {
        const fetched = await base.observeMany(missing, options);
        for (const [unit, observation] of fetched) held.set(unit, observation);
      } else {
        for (const unit of missing) held.set(unit, await base.observe(unit, options));
      }
    }
    const out = new Map<string, HostAppsSystemdObservation>();
    for (const unit of unique) {
      const observation = held.get(unit);
      if (observation !== undefined) out.set(unit, observation);
    }
    return out;
  }

  const driver: HostAppsDriver = {
    ...(base.observeTimer ? { observeTimer: base.observeTimer.bind(base) } : {}),
    observe,
    ...(base.observeMany ? { observeMany } : {}),
    restart: base.restart.bind(base),
    journal: base.journal.bind(base),
    proveBoot: base.proveBoot.bind(base),
    start: base.start.bind(base),
    probe: base.probe.bind(base),
  };

  return {
    driver,
    runScoped<T>(
      fn: (observed: ReadonlyMap<string, HostAppsSystemdObservation>) => Promise<T>,
    ): Promise<T> {
      const observed = new Map<string, HostAppsSystemdObservation>();
      return scope.run(observed, () => fn(observed));
    },
  };
}
