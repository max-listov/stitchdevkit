import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type CommandOutcome,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { runTerminalCommand } from '../../../src/terminal-command.ts';
import { thisAccountName } from '../../../src/this-account.ts';
import { isJournalctlNoMatchExit } from '../foreign-text/journalctl.ts';
import {
  parsePropertyRecords,
  parseSystemdRealtimeTimestamp,
  scalarProperty,
} from '../foreign-text/systemctl.ts';
import { ensureSignedBundle } from '../host-apps/macos-bundle/bundle.ts';
import { retirePreviousBundle } from '../host-apps/macos-bundle/move.ts';
import { previousDevkitBundlePaths } from '../host-apps/macos-bundle/paths.ts';
import { probeLocalPort } from '../node/local-port-ownership.ts';
import type { ReleaseMemorySystemdProbe } from '../node/policy/release-memory-contract.ts';
import { NODE_PROFILE_FILE } from '../node/settings/places.ts';
import {
  type NodeMemoryPauseSnapshot,
  readNodeMemoryPauses,
} from '../run/node-memory-pauses.ts';
import {
  type LaunchctlRunner,
  runLaunchctlCommand,
} from '../supervisor/launchd-managed-agent.ts';
import {
  followLaunchdLogFiles,
  type LaunchdProcessMetrics,
  readLaunchdProcessMetrics,
} from '../supervisor/launchd-managed-inspect.ts';
import {
  defaultDarwinLaunchdPaths,
  type ManagedLaunchdLauncher,
} from '../supervisor/launchd-managed-plist.ts';
import { lookupPosixGroup, lookupPosixPasswd } from '../system/os-identity.ts';
import { DevStandRunnerRefusal } from './contract.ts';
import { hostExecutableLookup } from './executable.ts';
import {
  readControlGroupListeningPorts,
  readProcessTreeListeningPortsDarwin,
} from './listening-ports.ts';
import { standNodePlaces } from './node-places.ts';
import type { PosixAccessIdentity } from './ownership.ts';
import { assertValidPosixIdentitySyntax } from './render.ts';

const DEFAULT_SYSTEMD_UNIT_DIR = '/etc/systemd/system';
const DEFAULT_VENDOR_UNIT_DIRS: readonly string[] = [
  '/run/systemd/system',
  '/usr/lib/systemd/system',
  '/lib/systemd/system',
];

/** Live systemd properties queried for a DEV stand unit. */
export interface DevStandSystemdUnitSnapshot {
  unit: string;
  loadState: string;
  activeState: string;
  subState: string;
  fragmentPath: string;
  mainPid: number | null;
  memoryCurrentBytes: number | null;
  /** systemd's `Result` of the unit's last run (`success`, `exit-code`, `timeout`, …). */
  result?: string;
  /** The unit's control group under the cgroup root, whose processes are the role's. */
  controlGroup?: string;
  /** When the unit's start began and when it became active, on the monotonic clock in µs. */
  inactiveExitMonotonicUs?: number;
  activeEnterMonotonicUs?: number;
  /** systemd's `NRestarts`: automatic restarts since the unit was last started by hand or loaded. */
  restarts?: number;
  /** When the running main process started (`ExecMainStartTimestamp`), ISO-8601; absent without one. */
  startedAt?: string;
}

export interface DevStandResolvedIdentity extends PosixAccessIdentity {
  user: string;
  group: string;
}

/** Injectable host seam for systemd/launchd, POSIX identity, policy files, probes, and clocks. */
/** What an address answered: `status` is `null` when nobody did. */
interface HttpProbeAnswer {
  ok: boolean;
  status: number | null;
  /** Where a redirect points. */
  location?: string | null;
}

export interface DevStandHostDriver {
  platform: NodeJS.Platform;
  homeDir: string;
  systemdUnitDir: string;
  vendorUnitDirs: readonly string[];
  launchdAgentsDir: string;
  launchdLogRoot: string;
  policyDir: string;
  stateRoot: string;
  effectiveUid: () => number | null;
  which: (name: string) => string | null;
  whichAll?: (name: string) => readonly string[];
  repoOwnerUid?: (canonicalRepoRoot: string) => Promise<number>;
  lookupPasswd: (
    key: string | number,
  ) => Promise<{ name: string; uid: number; gid: number }>;
  lookupGroup: (key: string | number) => Promise<{ name: string; gid: number }>;
  previewIdentity: () => { user: string; group: string };
  runSystemctl: LaunchctlRunner;
  runJournalctlCapture: LaunchctlRunner;
  runJournalctlFollow: (args: readonly string[]) => Promise<number>;
  runLaunchctl: LaunchctlRunner;
  /**
   * The signed launcher a LaunchAgent of `devkit process` and `devkit dev` starts its command
   * through (macOS): the StitchDevKit bundle, verified and installed again when it is missing or
   * stale, so the job is filed under the app rather than under the interpreter it runs.
   */
  signedLaunchdLauncher: () => Promise<ManagedLaunchdLauncher>;
  /** Removes the bundle from its previous place once the last job that started it there is gone (macOS). */
  retirePreviousBundle: () => Promise<void>;
  readLaunchdProcessMetrics: (pid: number) => Promise<LaunchdProcessMetrics>;
  followLogFiles: (logPaths: readonly string[], lines: number) => Promise<number>;
  showUnits: (
    units: readonly string[],
  ) => Promise<ReadonlyMap<string, DevStandSystemdUnitSnapshot>>;
  probeHttp: (
    url: string,
    timeoutMs: number,
    headers?: Readonly<Record<string, string>>,
  ) => Promise<HttpProbeAnswer>;
  readMemoryPauses: () => Promise<NodeMemoryPauseSnapshot>;
  /** Whether anyone on this machine listens on a TCP port. */
  probePort: (port: number) => Promise<'free' | 'occupied'>;
  /** The TCP ports the processes of a unit's control group listen on (Linux); `null` when they cannot be seen. */
  listeningPorts: (controlGroup: string) => Promise<number[] | null>;
  /** The TCP ports a process tree rooted at `pid` listens on (macOS); `null` when they cannot be seen. */
  listeningPortsForPid: (pid: number) => Promise<number[] | null>;
  releaseMemoryJudges?: {
    systemd?: ReleaseMemorySystemdProbe;
  };
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

function parseOptionalInt(raw: string | undefined, min: number): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null;
}

function parseUnitSnapshots(
  units: readonly string[],
  stdout: string,
): Map<string, DevStandSystemdUnitSnapshot> {
  const records = parsePropertyRecords(stdout);
  if (records.length !== units.length) {
    throw new DevStandRunnerRefusal(
      'dev-stand-command-failed',
      `systemctl show returned ${records.length} record(s) for ${units.length} requested unit(s)`,
    );
  }
  const snapshots = new Map<string, DevStandSystemdUnitSnapshot>();
  for (let index = 0; index < units.length; index += 1) {
    const unit = units[index];
    const record = records[index];
    if (unit === undefined || record === undefined) continue;
    const prop = (name: string) => scalarProperty(record, name);
    const result = prop('Result');
    const controlGroup = prop('ControlGroup');
    const inactiveExit = parseOptionalInt(prop('InactiveExitTimestampMonotonic'), 1);
    const activeEnter = parseOptionalInt(prop('ActiveEnterTimestampMonotonic'), 1);
    const restarts = parseOptionalInt(prop('NRestarts'), 0);
    const mainPid = parseOptionalInt(prop('MainPID'), 1);
    /* The timestamp outlives its process, so it is the running process's only while there is one. */
    const startedAt =
      mainPid === null
        ? null
        : (parseSystemdRealtimeTimestamp(prop('ExecMainStartTimestamp'))?.iso ?? null);
    snapshots.set(unit, {
      ...(restarts !== null ? { restarts } : {}),
      ...(startedAt !== null ? { startedAt } : {}),
      ...(result ? { result } : {}),
      ...(controlGroup ? { controlGroup } : {}),
      ...(inactiveExit !== null ? { inactiveExitMonotonicUs: inactiveExit } : {}),
      ...(activeEnter !== null ? { activeEnterMonotonicUs: activeEnter } : {}),
      unit,
      loadState: prop('LoadState') ?? 'unknown',
      activeState: prop('ActiveState') ?? 'unknown',
      subState: prop('SubState') ?? 'unknown',
      fragmentPath: prop('FragmentPath') ?? '',
      mainPid,
      memoryCurrentBytes: parseOptionalInt(prop('MemoryCurrent'), 0),
    });
  }
  return snapshots;
}

/** Require a zero exit code from a driver command or throw a typed `DevStandRunnerRefusal`. */
export function requireSystemctlZero(outcome: CommandOutcome, label: string): void {
  if (outcome.exitCode === 0) return;
  const how =
    outcome.exitCode === null ? `signal ${outcome.signal}` : `exit ${outcome.exitCode}`;
  const stderr = commandText(outcome, 'stderr', { trim: true, invalid: 'replace' });
  throw new DevStandRunnerRefusal(
    'dev-stand-command-failed',
    `${label} failed (${how})${stderr ? `: ${stderr}` : ''}`,
  );
}

/** Whether a `runJournalctlCapture` that searched the journal found nothing, rather than failed. */
export function journalSearchFoundNothing(outcome: CommandOutcome): boolean {
  const text = (channel: 'stdout' | 'stderr') =>
    commandText(outcome, channel, { trim: false, invalid: 'replace' });
  return isJournalctlNoMatchExit({
    exitCode: outcome.exitCode,
    stdout: text('stdout'),
    stderr: text('stderr'),
  });
}

function rootedDefaultPath(relativePath: string, fallback: string): string {
  const root = nodeTargetRoot({});
  return root === '/' ? fallback : path.join(root, relativePath);
}

async function defaultProbeHttp(
  url: string,
  timeoutMs: number,
  headers?: Readonly<Record<string, string>>,
): Promise<HttpProbeAnswer> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      ...(headers !== undefined ? { headers } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: response.status >= 200 && response.status < 400,
      status: response.status,
      location: response.headers.get('location'),
    };
  } catch {
    // tolerates: endpoint is still starting; caller retries until readiness timeout expires.
    return { ok: false, status: null };
  }
}

function resolveDriverPlatformPaths(
  platform: NodeJS.Platform,
  homeDir: string,
  overrides: Partial<DevStandHostDriver>,
) {
  const isDarwin = platform === 'darwin';
  const places = () => standNodePlaces({ platform, homeDir });
  const darwin =
    overrides.launchdAgentsDir === undefined || overrides.launchdLogRoot === undefined
      ? defaultDarwinLaunchdPaths({ homeDir, ...(isDarwin ? {} : { targetRoot: '/' }) })
      : undefined;
  return {
    policyDir: overrides.policyDir ?? places().policyDir,
    systemdUnitDir:
      overrides.systemdUnitDir ??
      (isDarwin
        ? DEFAULT_SYSTEMD_UNIT_DIR
        : rootedDefaultPath('etc/systemd/system', DEFAULT_SYSTEMD_UNIT_DIR)),
    stateRoot: overrides.stateRoot ?? places().stateRoot,
    launchdAgentsDir: overrides.launchdAgentsDir ?? darwin?.agentsDir ?? '',
    launchdLogRoot: overrides.launchdLogRoot ?? darwin?.logRoot ?? '',
  };
}

function defaultRunFinite(argv: readonly [string, ...string[]], timeoutMs: number) {
  return runFiniteCommand({
    argv,
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs,
  });
}

/** Build the default host driver backed by real `systemctl`/`launchctl`, logs, and POSIX identity. */
export function createDefaultDevStandHostDriver(
  overrides: Partial<DevStandHostDriver> = {},
): DevStandHostDriver {
  const platform = overrides.platform ?? process.platform;
  const homeDir = overrides.homeDir ?? os.homedir();
  const { policyDir, systemdUnitDir, stateRoot, launchdAgentsDir, launchdLogRoot } =
    resolveDriverPlatformPaths(platform, homeDir, overrides);
  const { which, whichAll } = hostExecutableLookup({
    ...(overrides.which !== undefined ? { which: overrides.which } : {}),
    ...(overrides.whichAll !== undefined ? { whichAll: overrides.whichAll } : {}),
  });
  const runSystemctl: DevStandHostDriver['runSystemctl'] =
    overrides.runSystemctl ??
    ((args, options) =>
      defaultRunFinite(
        ['systemctl', '--no-ask-password', ...args],
        options?.timeoutMs ?? 60_000,
      ));

  const showUnits: DevStandHostDriver['showUnits'] =
    overrides.showUnits ??
    (async (units) => {
      const unique = [...new Set(units)];
      if (unique.length === 0) return new Map();
      const outcome = await runSystemctl([
        'show',
        '--no-pager',
        '--timestamp=utc',
        '--property=Id,LoadState,ActiveState,SubState,FragmentPath,MainPID,MemoryCurrent,Result,ControlGroup,InactiveExitTimestampMonotonic,ActiveEnterTimestampMonotonic,NRestarts,ExecMainStartTimestamp',
        '--',
        ...unique,
      ]);
      requireSystemctlZero(outcome, `systemctl show ${unique.join(' ')}`);
      return parseUnitSnapshots(
        unique,
        commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
      );
    });

  return {
    platform,
    homeDir,
    systemdUnitDir,
    vendorUnitDirs: overrides.vendorUnitDirs ?? DEFAULT_VENDOR_UNIT_DIRS,
    signedLaunchdLauncher:
      overrides.signedLaunchdLauncher ??
      (async () => {
        const bundle = await ensureSignedBundle({ homeDirectory: homeDir, platform });
        return {
          executable: bundle.executablePath,
          bundleIdentifier: bundle.identifier,
          previousExecutable: previousDevkitBundlePaths(homeDir).executablePath,
        };
      }),
    retirePreviousBundle:
      overrides.retirePreviousBundle ??
      (async () => {
        const uid = process.getuid?.();
        if (platform !== 'darwin' || uid === undefined) return;
        // tolerates: the job this call started runs either way; the next start or installation tries again.
        await retirePreviousBundle({ homeDirectory: homeDir, uid }).catch(
          () => undefined,
        );
      }),
    launchdAgentsDir,
    launchdLogRoot,
    policyDir,
    stateRoot,
    effectiveUid:
      overrides.effectiveUid ??
      (() => (typeof process.geteuid === 'function' ? process.geteuid() : null)),
    which,
    whichAll,
    ...(overrides.repoOwnerUid !== undefined
      ? { repoOwnerUid: overrides.repoOwnerUid }
      : {}),
    lookupPasswd: overrides.lookupPasswd ?? lookupPosixPasswd,
    lookupGroup: overrides.lookupGroup ?? lookupPosixGroup,
    previewIdentity:
      overrides.previewIdentity ??
      (() => ({ user: thisAccountName(), group: thisAccountName() })),
    runSystemctl,
    runJournalctlCapture:
      overrides.runJournalctlCapture ??
      ((args, opts) =>
        defaultRunFinite(
          ['journalctl', '--no-pager', ...args],
          opts?.timeoutMs ?? 30_000,
        )),
    runJournalctlFollow:
      overrides.runJournalctlFollow ??
      ((args) =>
        runTerminalCommand({ argv: ['journalctl', ...args], environment: 'ambient' })),
    runLaunchctl: overrides.runLaunchctl ?? runLaunchctlCommand,
    readLaunchdProcessMetrics:
      overrides.readLaunchdProcessMetrics ?? readLaunchdProcessMetrics,
    followLogFiles: overrides.followLogFiles ?? followLaunchdLogFiles,
    showUnits,
    probePort: overrides.probePort ?? ((port) => probeLocalPort(port)),
    listeningPorts: overrides.listeningPorts ?? readControlGroupListeningPorts,
    listeningPortsForPid:
      overrides.listeningPortsForPid ?? readProcessTreeListeningPortsDarwin,
    probeHttp: overrides.probeHttp ?? defaultProbeHttp,
    readMemoryPauses:
      overrides.readMemoryPauses ??
      (() =>
        readNodeMemoryPauses({
          profileFile: path.join(policyDir, NODE_PROFILE_FILE),
        })),
    ...(overrides.releaseMemoryJudges !== undefined
      ? { releaseMemoryJudges: overrides.releaseMemoryJudges }
      : {}),
    ...(overrides.now !== undefined ? { now: overrides.now } : {}),
    ...(overrides.sleep !== undefined ? { sleep: overrides.sleep } : {}),
  };
}

/** Guard host service commands against platforms that lack both Linux systemd and macOS launchd. */
export function assertSupportedHost(driver: DevStandHostDriver, command: string): void {
  if (driver.platform !== 'linux' && driver.platform !== 'darwin') {
    throw new DevStandRunnerRefusal(
      'dev-stand-linux-required',
      `devkit dev ${command} requires Linux systemd or macOS launchd (current platform: ${driver.platform}); use \`devkit dev explain\` on unsupported hosts`,
    );
  }
}

/** Fail fast when a mutating Linux command targets `/etc/systemd/system` without root privileges. */
export function assertRootForSystemUnitDir(
  driver: DevStandHostDriver,
  command: string,
): void {
  if (driver.platform === 'darwin') return;
  if (
    path.resolve(driver.systemdUnitDir) === DEFAULT_SYSTEMD_UNIT_DIR &&
    driver.effectiveUid() !== 0
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-root-required',
      `devkit dev ${command} requires root privileges to manage units in ${driver.systemdUnitDir}; re-run with sudo`,
    );
  }
}

async function resolvePosixLookup<T>(
  lookup: () => Promise<T>,
  errorMessage: string,
): Promise<T> {
  try {
    return await lookup();
  } catch (error) {
    throw new DevStandRunnerRefusal('dev-stand-identity-invalid', errorMessage, {
      cause: error,
    });
  }
}

/**
 * Resolve target `User=` and `Group=` for rendering or host reconciliation.
 * On macOS (`darwin`), skips Linux `getent` and supplies the real user/effective uid and gid.
 * On other non-Linux platforms (`explain`), validates syntax purely without calling `getent`.
 * On Linux, resolves via `lookupPasswd`/`lookupGroup`, resolves omitted `--group` from
 * `passwd.gid`, and refuses defaulting to `User=root` when `stat(repoRoot).uid === 0`
 * unless `--user root` or `--allow-root` was explicitly passed.
 */
export async function resolveDevStandIdentity(input: {
  canonicalRepoRoot: string;
  driver: DevStandHostDriver;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  allowRootOnReadOnly?: boolean;
}): Promise<DevStandResolvedIdentity> {
  if (input.driver.platform !== 'linux') {
    const preview = input.driver.previewIdentity();
    const user = assertValidPosixIdentitySyntax(input.user ?? preview.user, 'user');
    const group = assertValidPosixIdentitySyntax(
      input.group ?? input.user ?? preview.group,
      'group',
    );
    if (input.driver.platform === 'darwin') {
      const info = os.userInfo();
      return { user, group, uid: input.driver.effectiveUid() ?? info.uid, gid: info.gid };
    }
    return { user, group, uid: -1, gid: -1 };
  }

  let passwd: { name: string; uid: number; gid: number };
  if (input.user !== undefined) {
    const userName = assertValidPosixIdentitySyntax(input.user, 'user');
    passwd = await resolvePosixLookup(
      () => input.driver.lookupPasswd(userName),
      `POSIX user "${userName}" could not be resolved`,
    );
  } else {
    const ownerUid =
      input.driver.repoOwnerUid !== undefined
        ? await input.driver.repoOwnerUid(input.canonicalRepoRoot)
        : (await stat(input.canonicalRepoRoot)).uid;
    if (ownerUid === 0 && !input.allowRoot && !input.allowRootOnReadOnly) {
      throw new DevStandRunnerRefusal(
        'dev-stand-root-user-refused',
        `repository "${input.canonicalRepoRoot}" is owned by root (uid 0); pass --user <account> or --allow-root explicitly to run DEV services as root`,
      );
    }
    passwd = await resolvePosixLookup(
      () => input.driver.lookupPasswd(ownerUid),
      `POSIX owner uid=${ownerUid} of "${input.canonicalRepoRoot}" could not be resolved`,
    );
  }

  const groupEntry =
    input.group !== undefined
      ? await (async () => {
          const groupName = assertValidPosixIdentitySyntax(input.group ?? '', 'group');
          return await resolvePosixLookup(
            () => input.driver.lookupGroup(groupName),
            `POSIX group "${groupName}" could not be resolved`,
          );
        })()
      : await resolvePosixLookup(
          () => input.driver.lookupGroup(passwd.gid),
          `primary POSIX group gid=${passwd.gid} for user "${passwd.name}" could not be resolved`,
        );

  return {
    user: passwd.name,
    group: groupEntry.name,
    uid: passwd.uid,
    gid: groupEntry.gid,
  };
}

/** Whether systemd currently considers a unit running or transitioning (`active`/`activating`/`reloading`/`deactivating`). */
export function isSystemdUnitActive(
  snapshot: DevStandSystemdUnitSnapshot | undefined,
): boolean {
  if (snapshot === undefined) return false;
  return (
    snapshot.activeState === 'active' ||
    snapshot.activeState === 'activating' ||
    snapshot.activeState === 'reloading' ||
    snapshot.activeState === 'deactivating'
  );
}

/** Compute the dynamic command timeout for stopping a wave of DEV stand roles. */
export function waveStopCommandTimeoutMs(stopTimeoutsMs: readonly number[]): number {
  const maxStop = stopTimeoutsMs.length > 0 ? Math.max(...stopTimeoutsMs) : 0;
  return Math.max(60_000, maxStop + 30_000);
}
