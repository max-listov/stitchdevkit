import {
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
  type StageCaptureInput,
  type StageOperatorInput,
} from '../engine/command.ts';

/** Where macOS keeps `launchctl`; every caller names it through this constant. */
export const LAUNCHCTL = '/bin/launchctl';

/** What a caller that must answer faster than the stage defaults bounds a `launchctl` call with. */
type LaunchctlBounds = { timeoutMs: number; maxOutputBytes: number };

/** A `launchctl` question: short, on the bounded system path, and nothing outlives it. */
export function launchctlCapture(
  args: string[],
  bounds?: LaunchctlBounds,
  signal?: AbortSignal,
): StageCaptureInput {
  return {
    command: LAUNCHCTL,
    args,
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: bounds?.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
    output: {
      capture: { maxBytes: bounds?.maxOutputBytes ?? STAGE_OUTPUT_MAX_BYTES },
      exit: 'judge',
    },
  };
}

/** What `launchctl print` exits with for a service its domain does not hold. */
const LAUNCHCTL_NO_SUCH_SERVICE = 113;

/**
 * Waits until launchd no longer holds a job that was booted out, up to `waitMs` (default 5 s).
 *
 * `bootout` returns before the job is gone, and a `bootstrap` of the same label meanwhile is
 * refused. Released is one answer only: the domain says it holds no such service. A `print` that
 * timed out or failed for any other reason says nothing about the job, and is asked again.
 */
export async function waitUntilLaunchdReleased(
  controller: { capture: StageCapture; sleep?(milliseconds: number): Promise<void> },
  service: string,
  bounds?: LaunchctlBounds,
  waitMs = 5_000,
): Promise<boolean> {
  const pollIntervalMs = 50;
  const maxAttempts = Math.max(1, Math.ceil(waitMs / pollIntervalMs));
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const observed = await controller.capture(
      launchctlCapture(['print', service], bounds),
    );
    if (observed.exitCode === LAUNCHCTL_NO_SUCH_SERVICE) return true;
    if (attempt < maxAttempts - 1) await (controller.sleep ?? Bun.sleep)(pollIntervalMs);
  }
  return false;
}

/**
 * A `bootstrap` refused only because launchd was still letting go of the job it replaces: the
 * previous job was loaded, has been released since, and the refusal is launchd's input/output
 * error. That one refusal is worth a second `bootstrap`; any other is the answer.
 */
export function isLaunchdBootstrapTransitionRace(
  previousWasLoaded: boolean,
  released: boolean,
  outcome: { exitCode: number | null; stdout: string; stderr: string },
): boolean {
  return (
    previousWasLoaded &&
    released &&
    outcome.exitCode === 5 &&
    /(?:bootstrap failed:\s*5|input\/output error)/iu.test(
      `${outcome.stdout}\n${outcome.stderr}`,
    )
  );
}

/** A `launchctl` change the operator sees: it ends with the command or not at all. */
export function launchctlRun(
  args: string[],
  bounds?: LaunchctlBounds,
): StageOperatorInput {
  return {
    command: LAUNCHCTL,
    args,
    cwd: '/',
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: bounds?.timeoutMs ?? STAGE_COMMAND_CEILING_MS,
    ...(bounds ? { maxOutputBytes: bounds.maxOutputBytes } : {}),
    output: 'operator',
  };
}
