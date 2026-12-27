import { parseLaunchctlPrint } from 'stitchkit/service-host';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { LAUNCHCTL } from '../supervisor/launchctl.ts';
import {
  isLaunchdBootstrapTransitionRace,
  waitUntilLaunchdReleased,
} from '../supervisor/launchctl-stage.ts';
import type { DesktopDevLaunchdManager } from './contract.ts';
import { DesktopDevError } from './errors.ts';
import { DEV_GROUP_DRAIN_MS } from './process-group.ts';

const MANAGER_TIMEOUT_MS = 120_000;
const MANAGER_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const LAUNCHCTL_NO_SUCH_SERVICE = 113;
/** Allow launchd to wait through `DEV_GROUP_DRAIN_MS` plus SIGKILL/exit margin before declaring bootout stuck. */
const LAUNCHD_BOOTOUT_RELEASE_WAIT_MS = DEV_GROUP_DRAIN_MS + 8_000;

export interface ManagerStatus {
  readonly kind: 'launchd';
  readonly online: boolean;
  readonly pid: number | null;
  readonly summary: string;
  readonly errLogPath?: string | null;
  readonly entryPresent?: boolean;
}

export interface DesktopDevManagerDriver {
  readonly kind: 'launchd';
  readonly name: string;
  status(): Promise<ManagerStatus>;
  restart(): Promise<'restarted' | 'recreated'>;
  stop(): Promise<void>;
  persist(): Promise<void>;
}

export interface LaunchctlCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LaunchdDriverOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly uid?: number;
  readonly runLaunchctl?: (args: readonly string[]) => Promise<LaunchctlCommandResult>;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Resolve the launchd domain and service target (`<domain>/<label>`). */
export function launchdServiceTarget(
  manager: DesktopDevLaunchdManager,
  uid: number = process.getuid?.() ?? 0,
): { readonly domain: string; readonly service: string } {
  const domain = manager.domain ?? `gui/${uid}`;
  return { domain, service: `${domain}/${manager.label}` };
}

async function runDefaultLaunchctl(
  args: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<LaunchctlCommandResult> {
  const outcome = await runFiniteCommand({
    argv: [LAUNCHCTL, ...args],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: MANAGER_MAX_OUTPUT_BYTES } },
    timeoutMs: MANAGER_TIMEOUT_MS,
  });
  return {
    exitCode: outcome.exitCode,
    stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
  };
}

export function createLaunchdManagerDriver(
  manager: DesktopDevLaunchdManager,
  options: LaunchdDriverOptions = {},
): DesktopDevManagerDriver {
  const { domain, service } = launchdServiceTarget(manager, options.uid);
  const run = options.runLaunchctl ?? ((args) => runDefaultLaunchctl(args, options.env));
  const sleep = options.sleep ?? ((ms) => sleepAbortable(ms));

  return {
    kind: 'launchd',
    name: manager.label,
    async status(): Promise<ManagerStatus> {
      const result = await run(['print', service]);
      if (result.exitCode === LAUNCHCTL_NO_SUCH_SERVICE) {
        return {
          kind: 'launchd',
          online: false,
          pid: null,
          summary: `${service} unloaded`,
          errLogPath: null,
          entryPresent: false,
        };
      }
      if (result.exitCode !== 0) {
        throw new DesktopDevError(
          'DEV_MANAGER_COMMAND_FAILED',
          `launchctl print ${service} failed (exit ${result.exitCode}): ${result.stderr}`,
        );
      }
      const pid = parseLaunchctlPrint(result.stdout).pid;
      return {
        kind: 'launchd',
        online: pid !== null,
        pid,
        summary:
          pid === null
            ? `${service} loaded (not running)`
            : `${service} online (pid ${pid})`,
        errLogPath: null,
        entryPresent: true,
      };
    },
    async restart(): Promise<'restarted' | 'recreated'> {
      const before = await run(['print', service]);
      if (before.exitCode !== 0 && before.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE) {
        throw new DesktopDevError(
          'DEV_MANAGER_COMMAND_FAILED',
          `launchctl print ${service} failed (exit ${before.exitCode}): ${before.stderr}`,
        );
      }
      const loaded = before.exitCode === 0;
      let released = !loaded;
      if (loaded) {
        const bootedOut = await run(['bootout', service]);
        if (
          bootedOut.exitCode !== 0 &&
          bootedOut.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE
        ) {
          throw new DesktopDevError(
            'DEV_MANAGER_COMMAND_FAILED',
            `launchctl bootout ${service} failed (exit ${bootedOut.exitCode}): ${bootedOut.stderr}`,
          );
        }
        released = await waitUntilLaunchdReleased(
          {
            capture: async (input) => {
              const observed = await run(input.args);
              return {
                exitCode: observed.exitCode ?? 1,
                stdout: observed.stdout,
                stderr: observed.stderr,
              };
            },
            sleep,
          },
          service,
          undefined,
          LAUNCHD_BOOTOUT_RELEASE_WAIT_MS,
        );
        if (!released) {
          throw new DesktopDevError(
            'DEV_MANAGER_COMMAND_FAILED',
            `launchctl bootout ${service} did not release the service in time`,
          );
        }
      }
      let booted = await run(['bootstrap', domain, manager.plistPath]);
      if (isLaunchdBootstrapTransitionRace(loaded, released, booted)) {
        await sleep(100);
        booted = await run(['bootstrap', domain, manager.plistPath]);
      }
      if (booted.exitCode !== 0) {
        throw new DesktopDevError(
          'DEV_MANAGER_COMMAND_FAILED',
          `launchctl bootstrap ${domain} ${manager.plistPath} failed (exit ${booted.exitCode}): ${booted.stderr}`,
        );
      }
      const kicked = await run(['kickstart', '-k', service]);
      if (kicked.exitCode !== 0) {
        throw new DesktopDevError(
          'DEV_MANAGER_COMMAND_FAILED',
          `launchctl kickstart -k ${service} failed (exit ${kicked.exitCode}): ${kicked.stderr}`,
        );
      }
      return loaded ? 'restarted' : 'recreated';
    },
    async stop(): Promise<void> {
      const result = await run(['bootout', service]);
      if (result.exitCode !== 0 && result.exitCode !== LAUNCHCTL_NO_SUCH_SERVICE) {
        throw new DesktopDevError(
          'DEV_MANAGER_COMMAND_FAILED',
          `launchctl bootout ${service} failed (exit ${result.exitCode}): ${result.stderr}`,
        );
      }
    },
    async persist(): Promise<void> {
      // launchd reads the job plist directly on disk; no separate dump file exists.
    },
  };
}

/** Construct the launchd manager driver for a `DesktopDevLaunchdManager`. */
export function createDesktopDevManagerDriver(
  manager: DesktopDevLaunchdManager,
  options: {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): DesktopDevManagerDriver {
  return createLaunchdManagerDriver(manager, { env: options.env });
}
