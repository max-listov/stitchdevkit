import type {
  DevStandHostDriver,
  DevStandSystemdUnitSnapshot,
} from '../dev-stand/host-driver.ts';
import { systemdUnitAwaitsRestart } from '../supervisor/systemd-unit-lifecycle.ts';
import { DEFAULT_QUICK_RUN_READINESS_TIMEOUT_MS, QuickRunRefusal } from './contract.ts';

const READINESS_POLL_INTERVAL_MS = 200;
const READINESS_PROBE_REQUEST_CAP_MS = 5_000;

function isProcessDeadOrRestarting(
  snapshot: DevStandSystemdUnitSnapshot | undefined,
): boolean {
  if (snapshot === undefined) return false;
  return (
    snapshot.activeState === 'failed' ||
    snapshot.activeState === 'inactive' ||
    systemdUnitAwaitsRestart(snapshot)
  );
}

/**
 * Poll process liveness and a loopback HTTP readiness URL until healthy, crashed/stopped,
 * or timed out. Fails closed with `quick-run-readiness-failed`.
 */
export async function waitForQuickRunReadiness(input: {
  readonly name: string;
  readonly unit: string;
  readonly readinessUrl: string;
  readonly timeoutMs?: number;
  readonly driver: DevStandHostDriver;
  readonly inspectState: () => Promise<DevStandSystemdUnitSnapshot | undefined>;
}): Promise<void> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_QUICK_RUN_READINESS_TIMEOUT_MS;
  const nowMs = () => (input.driver.now ?? (() => new Date()))().getTime();
  const sleep = input.driver.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = nowMs() + timeoutMs;

  for (;;) {
    const state = await input.inspectState();
    if (isProcessDeadOrRestarting(state)) {
      throw new QuickRunRefusal(
        'quick-run-readiness-failed',
        `process "${input.name}" (${input.unit}) entered ${state?.activeState}/${state?.subState} while waiting for readiness at ${input.readinessUrl}`,
      );
    }
    const remaining = deadline - nowMs();
    const probeTimeout = Math.max(
      1,
      Math.min(READINESS_PROBE_REQUEST_CAP_MS, remaining > 0 ? remaining : 1),
    );
    const probe = await input.driver.probeHttp(input.readinessUrl, probeTimeout);
    if (probe.ok) return;
    const afterRemaining = deadline - nowMs();
    if (afterRemaining <= 0) {
      throw new QuickRunRefusal(
        'quick-run-readiness-failed',
        `process "${input.name}" (${input.unit}) did not pass readiness probe ${input.readinessUrl} within ${timeoutMs}ms`,
      );
    }
    await sleep(Math.min(READINESS_POLL_INTERVAL_MS, afterRemaining));
  }
}
