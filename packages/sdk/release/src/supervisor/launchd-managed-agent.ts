import path from 'node:path';
import {
  isLaunchdStartingState,
  type LaunchdHostAdapter,
  parseLaunchctlPrint,
  resolveLaunchdDomain,
} from 'stitchkit/service-host';
import {
  type CommandOutcome,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import type { StageCapture } from '../engine/command.ts';
import { LAUNCHCTL } from './launchctl.ts';
import {
  isLaunchdBootstrapTransitionRace,
  waitUntilLaunchdReleased,
} from './launchctl-stage.ts';
import { forgetPendingLaunchdDefinition } from './launchd-loaded-definition.ts';

/** Exit code `launchctl print` returns when the domain holds no job for the label. */
export const LAUNCHCTL_NO_SUCH_SERVICE = 113;

/** Exit code `launchctl bootout` returns on macOS (`ESRCH`) when the service is already absent. */
export const LAUNCHCTL_NO_SUCH_PROCESS = 3;

const DEFAULT_LAUNCHCTL_TIMEOUT_MS = 30_000;
const DEFAULT_LAUNCHCTL_MAX_BYTES = 8 * 1024 * 1024;

/** Typed refusal codes thrown by managed LaunchAgent lifecycle and inspection helpers. */
type LaunchdAgentRefusalCode =
  'launchd-foreign-label' | 'launchd-command-failed' | 'launchd-bootout-timeout';

/** Structured failure thrown when a LaunchAgent operation refuses fail-closed. */
export class LaunchdAgentRefusal extends Error {
  constructor(
    readonly code: LaunchdAgentRefusalCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'LaunchdAgentRefusal';
  }
}

/** Injectable `launchctl` command runner seam. */
export type LaunchctlRunner = (
  args: readonly string[],
  options?: { timeoutMs?: number },
) => Promise<CommandOutcome>;

/** Result of loading and optionally starting a LaunchAgent. */
interface LoadLaunchdAgentResult {
  readonly domain: string;
  readonly label: string;
  readonly service: string;
  readonly bootstrapAttempts: 1 | 2;
  readonly kickstarted: boolean;
}

/** Result of restarting a LaunchAgent via `kickstart -k` or fresh `bootstrap`. */
interface RestartLaunchdAgentResult {
  readonly domain: string;
  readonly label: string;
  readonly service: string;
  readonly mode: 'kickstarted' | 'bootstrapped';
  readonly previousPid?: number | null;
  readonly previousRuns?: number | null;
}

/** Execute `/bin/launchctl` as a bounded finite command. */
export async function runLaunchctlCommand(
  args: readonly string[],
  options?: { timeoutMs?: number },
): Promise<CommandOutcome> {
  return await runFiniteCommand({
    argv: [LAUNCHCTL, ...args],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: DEFAULT_LAUNCHCTL_MAX_BYTES } },
    timeoutMs: options?.timeoutMs ?? DEFAULT_LAUNCHCTL_TIMEOUT_MS,
  });
}

/** Require a zero exit code from `launchctl` or throw a typed `LaunchdAgentRefusal`. */
export function requireLaunchctlZero(outcome: CommandOutcome, label: string): void {
  if (outcome.exitCode === 0) return;
  const how =
    outcome.exitCode === null ? `signal ${outcome.signal}` : `exit ${outcome.exitCode}`;
  const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
  const stdout = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  const detail = stderr || stdout;
  throw new LaunchdAgentRefusal(
    'launchd-command-failed',
    `${label} failed (${how})${detail ? `: ${detail}` : ''}`,
  );
}

function launchdDomainAdapterForRunner(
  runLaunchctl: LaunchctlRunner,
): LaunchdHostAdapter {
  const unsupported = async (): Promise<never> => {
    throw new Error('unsupported LaunchdHostAdapter operation during domain probe');
  };
  return {
    runCommand: async (_executable, args, options) => {
      const outcome = await runLaunchctl(args, options);
      return {
        exitCode: outcome.exitCode ?? -1,
        stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
        stderr: commandText(outcome, 'stderr', { trim: false, invalid: 'replace' }),
      };
    },
    readFile: unsupported,
    writeFileAtomic: unsupported,
    removeFile: unsupported,
    inspectPath: unsupported,
    canonicalPath: unsupported,
    now: () => Date.now(),
    sleep: (ms) => Bun.sleep(ms),
  };
}

/**
 * Resolve the active launchd domain target for `uid`:
 * `system` for root (`uid === 0`), `gui/<uid>` when a GUI login session exists, else `user/<uid>`.
 */
export async function resolveLaunchdUserDomain(
  uid: number,
  runLaunchctl: LaunchctlRunner = runLaunchctlCommand,
): Promise<string> {
  return await resolveLaunchdDomain({
    uid,
    adapter: launchdDomainAdapterForRunner(runLaunchctl),
  });
}

function canonicalizeDarwinPlistPath(targetPath: string): string {
  const normalized = path.posix.resolve(targetPath);
  if (
    normalized.startsWith('/private/var/') ||
    normalized.startsWith('/private/tmp/') ||
    normalized.startsWith('/private/etc/')
  ) {
    return normalized.slice('/private'.length);
  }
  return normalized;
}

/** Compare a launchctl-reported plist path against an expected path with macOS `/private` equivalence. */
export function sameLaunchdPlistPath(reported: string | null, expected: string): boolean {
  if (reported === null || reported.length === 0) return false;
  return canonicalizeDarwinPlistPath(reported) === canonicalizeDarwinPlistPath(expected);
}

function reportedPlistPathFromPrint(stdout: string): string | null {
  return parseLaunchctlPrint(stdout).path;
}

function assertOwnedLoadedPlist(
  service: string,
  stdout: string,
  expectedPlistPath: string,
): void {
  const reported = reportedPlistPathFromPrint(stdout);
  if (sameLaunchdPlistPath(reported, expectedPlistPath)) return;
  throw new LaunchdAgentRefusal(
    'launchd-foreign-label',
    `launchd job ${service} is bound to foreign plist "${reported ?? '<unknown>'}" (expected "${expectedPlistPath}")`,
  );
}

function launchctlStageController(
  runLaunchctl: LaunchctlRunner,
  sleep?: (ms: number) => Promise<void>,
): { capture: StageCapture; sleep?: (ms: number) => Promise<void> } {
  return {
    capture: async (input) => {
      const outcome = await runLaunchctl(input.args, {
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      });
      return {
        exitCode: outcome.exitCode ?? -1,
        stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
        stderr: commandText(outcome, 'stderr', { trim: false, invalid: 'replace' }),
      };
    },
    ...(sleep !== undefined ? { sleep } : {}),
  };
}

/**
 * Load (or reload) an owned LaunchAgent plist into `domain`, refusing foreign label shadowing.
 *
 * When the label is already loaded for `expectPlistPath ?? plistPath`, boots it out and waits
 * via `waitUntilLaunchdReleased`, enables the service, bootstraps with one retry on
 * `isLaunchdBootstrapTransitionRace`, and optionally kickstarts if `startNow` is requested.
 */
export async function loadAndStartLaunchdAgent(input: {
  readonly domain: string;
  readonly label: string;
  readonly plistPath: string;
  readonly expectPlistPath?: string;
  readonly stopTimeoutMs?: number;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly startNow?: boolean;
  /** Disable future automatic login/boot start after loading (used for `boot: 'manual'` / `--no-boot`). */
  readonly disableAtBoot?: boolean;
  /** Where DevKit keeps that the plist was rewritten without loading the job; loading it ends that. */
  readonly stateRoot?: string;
}): Promise<LoadLaunchdAgentResult> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const service = `${input.domain}/${input.label}`;
  const expectedPlist = input.expectPlistPath ?? input.plistPath;
  const controller = launchctlStageController(runLaunchctl, input.sleep);
  const bootoutTimeoutMs =
    input.stopTimeoutMs !== undefined
      ? Math.max(DEFAULT_LAUNCHCTL_TIMEOUT_MS, input.stopTimeoutMs + 10_000)
      : undefined;
  const releaseWaitMs =
    input.stopTimeoutMs !== undefined
      ? Math.max(5_000, input.stopTimeoutMs + 5_000)
      : undefined;

  const previous = await runLaunchctl(['print', service]);
  if (previous.exitCode !== 0 && previous.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE) {
    requireLaunchctlZero(previous, `launchctl print ${service}`);
  }
  const previousWasLoaded = previous.exitCode === 0;
  let released = !previousWasLoaded;

  if (previousWasLoaded) {
    const previousStdout = commandText(previous, 'stdout', {
      trim: false,
      invalid: 'replace',
    });
    assertOwnedLoadedPlist(service, previousStdout, expectedPlist);
    const bootout = await runLaunchctl(
      ['bootout', service],
      bootoutTimeoutMs !== undefined ? { timeoutMs: bootoutTimeoutMs } : undefined,
    );
    if (
      bootout.exitCode !== 0 &&
      bootout.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE &&
      bootout.exitCode !== LAUNCHCTL_NO_SUCH_PROCESS
    ) {
      requireLaunchctlZero(bootout, `launchctl bootout ${service}`);
    }
    released = await waitUntilLaunchdReleased(
      controller,
      service,
      undefined,
      releaseWaitMs,
    );
    if (!released) {
      throw new LaunchdAgentRefusal(
        'launchd-bootout-timeout',
        `launchd job ${service} remained loaded after bootout`,
      );
    }
  }

  const enabled = await runLaunchctl(['enable', service]);
  requireLaunchctlZero(enabled, `launchctl enable ${service}`);

  let bootstrap = await runLaunchctl(['bootstrap', input.domain, input.plistPath]);
  let bootstrapAttempts: 1 | 2 = 1;
  const bootstrapSnapshot = {
    exitCode: bootstrap.exitCode,
    stdout: commandText(bootstrap, 'stdout', { trim: false, invalid: 'replace' }),
    stderr: commandText(bootstrap, 'stderr', { trim: false, invalid: 'replace' }),
  };
  if (isLaunchdBootstrapTransitionRace(previousWasLoaded, released, bootstrapSnapshot)) {
    await (input.sleep ?? Bun.sleep)(100);
    bootstrap = await runLaunchctl(['bootstrap', input.domain, input.plistPath]);
    bootstrapAttempts = 2;
  }
  requireLaunchctlZero(
    bootstrap,
    `launchctl bootstrap ${input.domain} ${input.plistPath}`,
  );
  if (input.stateRoot !== undefined)
    await forgetPendingLaunchdDefinition(input.stateRoot, input.label);

  let kickstarted = false;
  if (input.startNow) {
    const postPrint = await runLaunchctl(['print', service]);
    requireLaunchctlZero(postPrint, `launchctl print ${service}`);
    const postStdout = commandText(postPrint, 'stdout', {
      trim: false,
      invalid: 'replace',
    });
    const parsedPost = parseLaunchctlPrint(postStdout);
    const alreadyRanOrActive =
      parsedPost.state === 'running' ||
      isLaunchdStartingState(parsedPost.state) ||
      parsedPost.lastExitCode !== null ||
      parsedPost.lastTerminatingSignal !== null;
    if (!alreadyRanOrActive) {
      const kick = await runLaunchctl(['kickstart', service]);
      requireLaunchctlZero(kick, `launchctl kickstart ${service}`);
      kickstarted = true;
    }
  }

  if (input.disableAtBoot) {
    const disabled = await runLaunchctl(['disable', service]);
    requireLaunchctlZero(disabled, `launchctl disable ${service}`);
  }

  return {
    domain: input.domain,
    label: input.label,
    service,
    bootstrapAttempts,
    kickstarted,
  };
}

/**
 * Restart an owned LaunchAgent: runs `launchctl kickstart -k` when already loaded for the same
 * plist (refusing foreign plists), or bootstraps and starts it when unloaded.
 */
export async function restartLaunchdAgent(input: {
  readonly domain: string;
  readonly label: string;
  readonly plistPath: string;
  readonly expectPlistPath?: string;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly disableAtBoot?: boolean;
  readonly stateRoot?: string;
}): Promise<RestartLaunchdAgentResult> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const service = `${input.domain}/${input.label}`;
  const expectedPlist = input.expectPlistPath ?? input.plistPath;
  const current = await runLaunchctl(['print', service]);
  if (current.exitCode !== 0 && current.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE) {
    requireLaunchctlZero(current, `launchctl print ${service}`);
  }
  if (current.exitCode === 0) {
    const stdout = commandText(current, 'stdout', { trim: false, invalid: 'replace' });
    assertOwnedLoadedPlist(service, stdout, expectedPlist);
    const parsed = parseLaunchctlPrint(stdout);
    const previousPid = parsed.pid;
    const previousRuns = parsed.runs;
    const kick = await runLaunchctl(['kickstart', '-k', service]);
    requireLaunchctlZero(kick, `launchctl kickstart -k ${service}`);
    if (input.disableAtBoot) {
      const disabled = await runLaunchctl(['disable', service]);
      requireLaunchctlZero(disabled, `launchctl disable ${service}`);
    }
    return {
      domain: input.domain,
      label: input.label,
      service,
      mode: 'kickstarted',
      previousPid,
      previousRuns,
    };
  }
  await loadAndStartLaunchdAgent({ ...input, startNow: true });
  return {
    domain: input.domain,
    label: input.label,
    service,
    mode: 'bootstrapped',
    previousPid: null,
    previousRuns: null,
  };
}

/**
 * Stop an owned LaunchAgent via `launchctl bootout` and wait until launchd releases it.
 *
 * Leaves the `.plist` file on disk intact so `KeepAlive` never respawns it while stopped.
 * Refuses foreign plists when `plistPath` is supplied.
 */
export async function stopLaunchdAgent(input: {
  readonly domain: string;
  readonly label: string;
  readonly plistPath?: string;
  readonly stopTimeoutMs?: number;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<{ readonly wasLoaded: boolean }> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const service = `${input.domain}/${input.label}`;
  const bootoutTimeoutMs =
    input.stopTimeoutMs !== undefined
      ? Math.max(DEFAULT_LAUNCHCTL_TIMEOUT_MS, input.stopTimeoutMs + 10_000)
      : undefined;
  const releaseWaitMs =
    input.stopTimeoutMs !== undefined
      ? Math.max(5_000, input.stopTimeoutMs + 5_000)
      : undefined;
  const current = await runLaunchctl(['print', service]);
  if (current.exitCode === LAUNCHCTL_NO_SUCH_SERVICE) {
    return { wasLoaded: false };
  }
  requireLaunchctlZero(current, `launchctl print ${service}`);
  if (input.plistPath !== undefined) {
    const stdout = commandText(current, 'stdout', { trim: false, invalid: 'replace' });
    assertOwnedLoadedPlist(service, stdout, input.plistPath);
  }
  const bootout = await runLaunchctl(
    ['bootout', service],
    bootoutTimeoutMs !== undefined ? { timeoutMs: bootoutTimeoutMs } : undefined,
  );
  if (
    bootout.exitCode !== 0 &&
    bootout.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE &&
    bootout.exitCode !== LAUNCHCTL_NO_SUCH_PROCESS
  ) {
    requireLaunchctlZero(bootout, `launchctl bootout ${service}`);
  }
  const controller = launchctlStageController(runLaunchctl, input.sleep);
  const released = await waitUntilLaunchdReleased(
    controller,
    service,
    undefined,
    releaseWaitMs,
  );
  if (!released) {
    throw new LaunchdAgentRefusal(
      'launchd-bootout-timeout',
      `launchd job ${service} remained loaded after bootout`,
    );
  }
  return { wasLoaded: true };
}
