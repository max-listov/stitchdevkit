import { isLaunchdStartingState } from 'stitchkit/service-host';
import {
  LaunchdAgentRefusal,
  loadAndStartLaunchdAgent,
  sameLaunchdPlistPath,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  readLaunchdLogTail,
} from '../supervisor/launchd-managed-inspect.ts';
import { type DevStandRole, DevStandRunnerRefusal } from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import { type DevStandLaunchdRolePaths, rethrowLaunchdRefusal } from './launchd-plan.ts';

const JOB_POLL_INTERVAL_MS = 100;
const JOB_FAILURE_LOG_LINES = 20;
const DEFAULT_JOB_TIMEOUT_MS = 120_000;

/** Inspect one LaunchAgent, mapping `LaunchdAgentRefusal` into `DevStandRunnerRefusal`. */
export async function inspectAgentChecked(
  domain: string,
  paths: DevStandLaunchdRolePaths,
  driver: DevStandHostDriver,
): Promise<LaunchdAgentInspection> {
  try {
    return await inspectLaunchdAgent({
      domain,
      label: paths.label,
      runLaunchctl: driver.runLaunchctl,
      readProcessMetrics: driver.readLaunchdProcessMetrics,
    });
  } catch (error) {
    rethrowLaunchdRefusal(error);
  }
}

/** Refuse an already-loaded LaunchAgent if its plist path does not match our owned plist. */
export function assertLoadedPlistOwnedOrRefuse(
  domain: string,
  paths: DevStandLaunchdRolePaths,
  inspection: LaunchdAgentInspection,
): void {
  if (sameLaunchdPlistPath(inspection.plistPath, paths.plistPath)) return;
  throw new DevStandRunnerRefusal(
    'dev-stand-ownership-refused',
    `launchd job ${domain}/${paths.label} is bound to foreign plist "${inspection.plistPath ?? '<unknown>'}" (expected "${paths.plistPath}")`,
  );
}

async function readLaunchdJobFailureLogTail(logPath: string): Promise<string> {
  try {
    return (await readLaunchdLogTail(logPath, JOB_FAILURE_LOG_LINES)).trim();
  } catch (error) {
    // tolerates: unreadable job log leaves the refusal carrying the exit status and state alone.
    return `(log unreadable: ${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * Run a oneshot DEV stand job role in macOS `launchd` and poll until exit code 0, failing closed
 * on non-zero exit, `spawn failed`, unexpected unload, or timeout.
 */
export async function runLaunchdJob(input: {
  readonly domain: string;
  readonly role: DevStandRole;
  readonly paths: DevStandLaunchdRolePaths;
  readonly driver: DevStandHostDriver;
  readonly restart: boolean;
}): Promise<void> {
  const { domain, role, paths, driver, restart } = input;
  const nowMs = () => (driver.now ?? (() => new Date()))().getTime();
  const sleep = driver.sleep ?? ((ms: number) => Bun.sleep(ms));

  if (!restart) {
    const existing = await inspectAgentChecked(domain, paths, driver);
    const existingSignal = existing.lastTerminatingSignal ?? null;
    if (
      existing.loaded &&
      existing.state !== 'running' &&
      !isLaunchdStartingState(existing.state) &&
      existing.jobState !== 'spawn failed' &&
      existingSignal === null &&
      existing.lastExitCode === 0
    ) {
      assertLoadedPlistOwnedOrRefuse(domain, paths, existing);
      return;
    }
  }

  try {
    /* A job plist sets RunAtLoad=true so bootstrap spawns it once without double-running via kickstart. */
    await loadAndStartLaunchdAgent({
      domain,
      label: paths.label,
      plistPath: paths.plistPath,
      stateRoot: driver.stateRoot,
      runLaunchctl: driver.runLaunchctl,
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      startNow: false,
    });
  } catch (error) {
    if (error instanceof LaunchdAgentRefusal && error.code === 'launchd-foreign-label') {
      rethrowLaunchdRefusal(error);
    }
    const log = await readLaunchdJobFailureLogTail(paths.logPath);
    throw new DevStandRunnerRefusal(
      'dev-stand-job-failed',
      `job "${role.id}" (${paths.unit}) failed to start in launchd: ${error instanceof Error ? error.message : String(error)}${log ? `\n${log}` : ''}`,
      { cause: error },
    );
  }

  const timeoutMs = role.job?.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const deadline = nowMs() + timeoutMs;

  for (;;) {
    const inspection = await inspectAgentChecked(domain, paths, driver);
    const terminatingSignal = inspection.lastTerminatingSignal ?? null;
    const stillActive =
      inspection.state === 'running' || isLaunchdStartingState(inspection.state);
    if (
      inspection.jobState === 'spawn failed' ||
      (!stillActive &&
        (terminatingSignal !== null ||
          (inspection.lastExitCode !== null && inspection.lastExitCode !== 0)))
    ) {
      const log = await readLaunchdJobFailureLogTail(paths.logPath);
      const detail =
        inspection.jobState === 'spawn failed'
          ? 'spawn failed'
          : terminatingSignal !== null
            ? `terminated by signal ${terminatingSignal}`
            : `exit code ${inspection.lastExitCode}`;
      throw new DevStandRunnerRefusal(
        'dev-stand-job-failed',
        `job "${role.id}" (${paths.unit}) did not complete successfully (${detail})${log ? `\n${log}` : ''}`,
      );
    }
    if (inspection.loaded && !stillActive && inspection.lastExitCode === 0) {
      return;
    }
    if (!inspection.loaded) {
      const log = await readLaunchdJobFailureLogTail(paths.logPath);
      throw new DevStandRunnerRefusal(
        'dev-stand-job-failed',
        `job "${role.id}" (${paths.unit}) unloaded before reporting exit code 0${log ? `\n${log}` : ''}`,
      );
    }
    const remaining = deadline - nowMs();
    if (remaining <= 0) {
      try {
        await stopLaunchdAgent({
          domain,
          label: paths.label,
          plistPath: paths.plistPath,
          runLaunchctl: driver.runLaunchctl,
          ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        });
      } catch {
        // tolerates: best-effort bootout after a job timeout; the timeout refusal itself is reported.
      }
      const log = await readLaunchdJobFailureLogTail(paths.logPath);
      throw new DevStandRunnerRefusal(
        'dev-stand-job-failed',
        `job "${role.id}" (${paths.unit}) timed out after ${timeoutMs}ms while still ${inspection.state ?? 'running'}${log ? `\n${log}` : ''}`,
      );
    }
    await sleep(Math.min(JOB_POLL_INTERVAL_MS, remaining));
  }
}
