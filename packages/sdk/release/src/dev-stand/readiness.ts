import { systemdUnitAwaitsRestart } from '../supervisor/systemd-unit-lifecycle.ts';
import { type DevStandRole, DevStandRunnerRefusal } from './contract.ts';
import type { DevStandHostDriver, DevStandSystemdUnitSnapshot } from './host-driver.ts';
import { strangerHoldsReadinessPort } from './role-listening-ports.ts';

const READINESS_POLL_INTERVAL_MS = 200;
const READINESS_PROBE_REQUEST_CAP_MS = 5_000;

function isUnitDeadOrRestarting(
  snapshot: DevStandSystemdUnitSnapshot | undefined,
): boolean {
  if (snapshot === undefined) return false;
  return (
    snapshot.activeState === 'failed' ||
    snapshot.activeState === 'inactive' ||
    systemdUnitAwaitsRestart(snapshot)
  );
}

/** Poll service state and optional loopback HTTP readiness until healthy, crashed, or timed out. */
export async function waitForDevStandRoleReadiness(
  role: DevStandRole,
  unit: string,
  driver: DevStandHostDriver,
  inspectUnit?: (unit: string) => Promise<DevStandSystemdUnitSnapshot | undefined>,
): Promise<void> {
  const readiness = role.readiness;
  const nowMs = () => (driver.now ?? (() => new Date()))().getTime();
  const sleep = driver.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = readiness === undefined ? 0 : nowMs() + readiness.timeoutMs;

  for (;;) {
    const state =
      inspectUnit !== undefined
        ? await inspectUnit(unit)
        : (await driver.showUnits([unit])).get(unit);
    if (isUnitDeadOrRestarting(state)) {
      const detail =
        readiness === undefined
          ? `failed immediately after start (${state?.activeState}/${state?.subState})`
          : `entered ${state?.activeState}/${state?.subState} while waiting for readiness at ${readiness.url}`;
      throw new DevStandRunnerRefusal(
        'dev-stand-readiness-failed',
        `role "${role.id}" (${unit}) ${detail}`,
      );
    }
    if (readiness === undefined) return;
    const remaining = deadline - nowMs();
    const probeTimeout = Math.max(
      1,
      Math.min(READINESS_PROBE_REQUEST_CAP_MS, remaining > 0 ? remaining : 1),
    );
    const probe = await driver.probeHttp(readiness.url, probeTimeout, readiness.headers);
    if (probe.ok && !(await strangerHoldsReadinessPort(role, state, driver))) return;
    const afterRemaining = deadline - nowMs();
    if (afterRemaining <= 0) {
      throw new DevStandRunnerRefusal(
        'dev-stand-readiness-failed',
        probe.ok
          ? `${readiness.url} is answered by another program, not by role "${role.id}" (${unit}), after ${readiness.timeoutMs}ms`
          : `role "${role.id}" (${unit}) did not pass readiness probe ${readiness.url} within ${readiness.timeoutMs}ms`,
      );
    }
    await sleep(Math.min(READINESS_POLL_INTERVAL_MS, afterRemaining));
  }
}
