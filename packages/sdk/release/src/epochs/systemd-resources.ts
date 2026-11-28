import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../host-apps/driver-contract.ts';
import { uptimeMs } from '../host-apps/row-projection.ts';
import { createDefaultHostAppsDriver } from '../host-apps/systemd-driver.ts';
import { readHostUptimeSeconds } from '../system/boot-clock.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import type { EpochResources } from './node-contract.ts';
import type { EpochSubject } from './subject.ts';

/** The host-apps observer and boot clock, with a second read binding metrics to the same process. */
export async function readSystemdResources(
  targets: EpochSubject['systemdTargets'],
  input: {
    driver?: Pick<HostAppsDriver, 'observe' | 'observeMany'>;
    readUptimeSeconds?: () => Promise<number>;
  } = {},
): Promise<EpochResources> {
  const rows: EpochResources['rows'] = [];
  const unavailable: EpochResources['unavailable'] = [];
  if (targets.length === 0) return { rows, unavailable };
  const driver = input.driver ?? createDefaultHostAppsDriver();
  const units = [...new Set(targets.map((target) => target.unit))];
  const observe = async () =>
    driver.observeMany
      ? driver.observeMany(units)
      : new Map(
          await Promise.all(
            units.map(
              async (unit): Promise<[string, HostAppsSystemdObservation]> => [
                unit,
                await driver.observe(unit),
              ],
            ),
          ),
        );
  let before: ReadonlyMap<string, HostAppsSystemdObservation>;
  let after: ReadonlyMap<string, HostAppsSystemdObservation>;
  let boot: number | null = null;
  let clockFailure: string | null = null;
  try {
    before = await observe();
    try {
      boot = await (input.readUptimeSeconds ?? readHostUptimeSeconds)();
      if (!Number.isFinite(boot) || boot < 0) {
        boot = null;
        clockFailure = 'systemd-boot-clock-invalid';
      }
    } catch (cause) {
      clockFailure = `systemd-boot-clock-unavailable: ${describeFailure(cause)}`;
    }
    after = await observe();
  } catch (cause) {
    return {
      rows,
      unavailable: targets.map((target) => ({
        target: target.id,
        reason: `systemd-observation-unavailable: ${describeFailure(cause)}`,
      })),
    };
  }
  for (const target of targets) {
    const first = before.get(target.unit);
    const last = after.get(target.unit);
    let reason: string | null = null;
    let age: number | null = null;
    if (!first || !last) reason = 'systemd-observation-missing';
    else if (first.loadState !== 'loaded' || last.loadState !== 'loaded')
      reason = 'systemd-unit-not-loaded';
    else if (
      first.pid !== last.pid ||
      first.invocationId !== last.invocationId ||
      first.activeEnterTimestampMonotonic !== last.activeEnterTimestampMonotonic ||
      first.activeState !== last.activeState ||
      first.subState !== last.subState ||
      first.restarts !== last.restarts
    )
      reason = 'systemd-process-changed';
    else if (first.restarts === null) reason = 'systemd-restarts-unavailable';
    else if (first.activeState === 'active' && first.subState === 'running') {
      const start = first.activeEnterTimestampMonotonic;
      if (first.pid === null || first.pid <= 0) reason = 'systemd-process-missing';
      else if (clockFailure) reason = clockFailure;
      else if (
        boot === null ||
        start === null ||
        start <= 0 ||
        start / 1000 > boot * 1000
      )
        reason = 'systemd-start-clock-unavailable';
      else {
        const seconds = boot;
        age = await uptimeMs(start, async () => seconds);
      }
    }
    if (reason || !first || first.restarts === null) {
      unavailable.push({
        target: target.id,
        reason: reason ?? 'systemd-observation-missing',
      });
      continue;
    }
    rows.push({
      target: target.id,
      processName: target.unit,
      state: first.activeState,
      pid: first.pid !== null && first.pid > 0 ? first.pid : null,
      restarts: first.restarts,
      uptimeMs: age,
      memoryBytes: first.memoryCurrentBytes,
      // A single cumulative counter does not measure a CPU percentage.
      cpuPercent: null,
      releaseSha: null,
    });
  }
  return { rows, unavailable };
}
