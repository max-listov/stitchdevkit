import { observeProcessInstance, type ProcessInstance } from 'stitchkit/process';
import { z } from 'zod';
import {
  ambientEnvironmentWith,
  commandText,
  parseJsonOrNull,
  runFiniteCommand,
} from '../../../../src/index.ts';
import { pm2JlistCommand } from '../../adapters/pm2-jlist-command.ts';
import { runStageCommand } from '../../engine/command.ts';
import type {
  DevStandRoleDeclaration,
  DevStandRoleObservation,
  NodeDevStandDeclaration,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import { observePidfileRole, startPidfileRole, stopPidfileRole } from './pidfile-role.ts';
import {
  type IsolatedProcessGroup,
  isTrackedProcessAlive,
  type PidfileControlDeps,
  readIsolatedProcessGroup,
} from './process-isolation.ts';

type SystemdRole = Extract<DevStandRoleDeclaration, { kind: 'systemd' }>;
type Pm2Role = Extract<DevStandRoleDeclaration, { kind: 'pm2' }>;

export type Pm2ListEntry = z.infer<typeof Pm2ListEntrySchema>;
export type Pm2SnapshotCache = Map<string, Promise<readonly Pm2ListEntry[] | null>>;

export interface RoleControlOptions {
  systemctlCommand?: string;
  pidfile?: PidfileControlDeps;
  /** Shared per-call PM2 daemon census keyed by executable and `PM2_HOME`, avoiding one `pm2 jlist` spawn per role. */
  pm2Snapshots?: Pm2SnapshotCache;
}

const Pm2ListEntrySchema = z.looseObject({
  name: z.string().optional(),
  pid: z.number().int().nonnegative().optional(),
  pm2_env: z
    .looseObject({
      status: z.string().optional(),
    })
    .optional(),
});

function parseSystemdProperties(stdout: string): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) properties.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return properties;
}

async function inspectSystemdRole(
  role: SystemdRole,
  options: RoleControlOptions,
): Promise<{ observation: DevStandRoleObservation; activeState: string }> {
  const systemctl = options.systemctlCommand ?? 'systemctl';
  try {
    const result = await runFiniteCommand({
      argv: [
        systemctl,
        'show',
        role.unit,
        '--property=LoadState,ActiveState,MainPID,TasksCurrent',
      ],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16_384 } },
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0) {
      return {
        activeState: '',
        observation: {
          id: role.id,
          kind: 'systemd',
          status: 'unknown',
          pid: null,
          unit: role.unit,
          processName: null,
        },
      };
    }
    const props = parseSystemdProperties(commandText(result, 'stdout', { trim: true }));
    const activeState = props.get('ActiveState') ?? '';
    const parsedPid = Number(props.get('MainPID') ?? '');
    const pid = Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
    const tasksRaw = props.get('TasksCurrent') ?? '';
    const tasks = /^\d+$/.test(tasksRaw) ? Number(tasksRaw) : 0;
    const running =
      activeState === 'active' ||
      activeState === 'reloading' ||
      activeState === 'activating' ||
      activeState === 'deactivating' ||
      tasks > 0;
    /*
     * `systemctl show` answers for a unit that does not exist as it does for a stopped one
     * (`ActiveState=inactive`), and says which only in `LoadState`. A unit the manager has not
     * loaded is a name nobody runs under: a misspelt declaration beside a living service.
     */
    const stopped =
      !running &&
      props.get('LoadState') === 'loaded' &&
      (activeState === 'inactive' || activeState === 'failed' || activeState === 'dead');
    return {
      activeState,
      observation: {
        id: role.id,
        kind: 'systemd',
        status: running ? 'running' : stopped ? 'stopped' : 'unknown',
        pid: running ? pid : null,
        unit: role.unit,
        processName: null,
      },
    };
  } catch {
    return {
      activeState: '',
      observation: {
        id: role.id,
        kind: 'systemd',
        status: 'unknown',
        pid: null,
        unit: role.unit,
        processName: null,
      },
    };
  }
}

function classifyPm2Status(
  status: string | undefined,
): 'running' | 'stopped' | 'unknown' {
  if (
    status === 'online' ||
    status === 'launching' ||
    status === 'stopping' ||
    status === 'waiting restart'
  ) {
    return 'running';
  }
  if (status === 'stopped' || status === 'errored') return 'stopped';
  return 'unknown';
}

interface Pm2RoleInspection {
  observation: DevStandRoleObservation;
  activePids: number[];
  allOnline: boolean;
}

async function fetchPm2List(
  role: Pm2Role,
  projectRoot: string,
): Promise<readonly Pm2ListEntry[] | null> {
  try {
    const env = role.pm2Home ? { PM2_HOME: role.pm2Home } : {};
    const command = pm2JlistCommand({ cwd: projectRoot, env });
    const result = await runStageCommand({
      command: role.pm2Command ?? command.command,
      args: command.args,
      cwd: command.cwd,
      ...(command.env ? { env: command.env } : {}),
      descendants: 'terminate-after-leader',
      timeoutMs: command.timeoutMs ?? 15_000,
      output: { capture: { maxBytes: 1_048_576 }, exit: 'require-zero' },
    });
    const list = z.array(Pm2ListEntrySchema).safeParse(parseJsonOrNull(result.stdout));
    return list.success ? list.data : null;
  } catch {
    // tolerates: unreachable or malformed PM2 daemon output; caller reports the role as `unknown`.
    return null;
  }
}

function readPm2List(
  role: Pm2Role,
  projectRoot: string,
  pm2Snapshots?: Pm2SnapshotCache,
): Promise<readonly Pm2ListEntry[] | null> {
  if (!pm2Snapshots) return fetchPm2List(role, projectRoot);
  const key = `${role.pm2Command ?? 'pm2'}\0${role.pm2Home ?? ''}`;
  const existing = pm2Snapshots.get(key);
  if (existing) return existing;
  const pending = fetchPm2List(role, projectRoot);
  pm2Snapshots.set(key, pending);
  return pending;
}

async function inspectPm2Role(
  role: Pm2Role,
  projectRoot: string,
  pm2Snapshots?: Pm2SnapshotCache,
): Promise<Pm2RoleInspection> {
  const unknown: Pm2RoleInspection = {
    observation: {
      id: role.id,
      kind: 'pm2',
      status: 'unknown',
      pid: null,
      unit: null,
      processName: role.processName,
    },
    activePids: [],
    allOnline: false,
  };
  const entries = await readPm2List(role, projectRoot, pm2Snapshots);
  if (!entries) return unknown;
  const matches = entries.filter((entry) => entry.name === role.processName);
  /*
   * A process the daemon stopped stays in its list as `stopped`. One it does not list at all was
   * never given to this daemon: the role lives under another account's PM2 (a sweep run as root
   * asks root's), or under none. Neither is a stopped role.
   */
  if (matches.length === 0) return unknown;
  const statuses = matches.map((entry) => classifyPm2Status(entry.pm2_env?.status));
  if (statuses.some((state) => state === 'unknown')) return unknown;

  const activePids = [
    ...new Set(
      matches
        .filter((_, index) => statuses[index] === 'running')
        .map((entry) => entry.pid)
        .filter(
          (pid): pid is number =>
            typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0,
        ),
    ),
  ];
  const anyRunning = statuses.some((state) => state === 'running');
  const allOnline = matches.every((entry) => entry.pm2_env?.status === 'online');
  return {
    observation: {
      id: role.id,
      kind: 'pm2',
      status: anyRunning ? 'running' : 'stopped',
      pid: anyRunning ? (activePids[0] ?? null) : null,
      unit: null,
      processName: role.processName,
    },
    activePids,
    allOnline,
  };
}

/** Observes all declared roles of a dev stand, sharing one PM2 census per daemon. */
export async function observeStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<DevStandRoleObservation[]> {
  const pm2Snapshots = options.pm2Snapshots ?? new Map();
  const results: DevStandRoleObservation[] = [];
  for (const role of stand.roles) {
    if (role.kind === 'systemd') {
      results.push((await inspectSystemdRole(role, options)).observation);
    } else if (role.kind === 'pm2') {
      results.push(
        (await inspectPm2Role(role, stand.projectRoot, pm2Snapshots)).observation,
      );
    } else {
      results.push(await observePidfileRole(role, options.pidfile));
    }
  }
  return results;
}

async function stopSystemdRole(
  role: SystemdRole,
  options: RoleControlOptions,
): Promise<void> {
  const before = await inspectSystemdRole(role, options);
  if (before.observation.status === 'unknown') {
    throw new DevStandError(
      'role-stop-failed',
      `unable to observe systemd unit ${role.unit}`,
    );
  }
  if (before.observation.status === 'stopped') return;
  const systemctl = options.systemctlCommand ?? 'systemctl';
  const result = await runFiniteCommand({
    argv: [systemctl, 'stop', role.unit],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 } },
    timeoutMs: role.stopTimeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-stop-failed',
      `systemctl stop ${role.unit} exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const deadline = Date.now() + role.stopTimeoutMs;
  for (;;) {
    const state = await inspectSystemdRole(role, options);
    if (state.observation.status === 'stopped') return;
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-quiescence-timeout',
        `systemd unit ${role.unit} did not reach stopped state`,
      );
    }
    await Bun.sleep(100);
  }
}

async function stopPm2Role(
  role: Pm2Role,
  projectRoot: string,
  options: RoleControlOptions,
): Promise<void> {
  const before = await inspectPm2Role(role, projectRoot);
  if (before.observation.status === 'unknown') {
    throw new DevStandError(
      'role-stop-failed',
      `unable to observe PM2 process ${role.processName}`,
    );
  }
  if (before.observation.status === 'stopped') return;

  const pidfileDeps = options.pidfile ?? {};
  const observeInstance = pidfileDeps.observeInstance ?? observeProcessInstance;
  const trackedPids: Array<{
    pid: number;
    instance: ProcessInstance | null;
    isolatedGroup: IsolatedProcessGroup | null;
  }> = [];
  for (const pid of before.activePids) {
    const observed = await observeInstance(pid);
    const isolatedGroup = await readIsolatedProcessGroup(pid, pidfileDeps);
    trackedPids.push({
      pid,
      instance: observed.state === 'observed' ? observed.instance : null,
      isolatedGroup,
    });
  }

  const result = await runFiniteCommand({
    argv: [role.pm2Command ?? 'pm2', 'stop', role.processName],
    cwd: projectRoot,
    environment: role.pm2Home
      ? ambientEnvironmentWith({ PM2_HOME: role.pm2Home })
      : 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 32_768 } },
    timeoutMs: role.stopTimeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-stop-failed',
      `pm2 stop ${role.processName} exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const deadline = Date.now() + role.stopTimeoutMs;
  for (;;) {
    const state = await inspectPm2Role(role, projectRoot);
    if (state.observation.status === 'stopped') {
      let anyTrackedAlive = false;
      for (const tracked of trackedPids) {
        if (await isTrackedProcessAlive(tracked, pidfileDeps)) {
          anyTrackedAlive = true;
          break;
        }
      }
      if (!anyTrackedAlive) return;
    }
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-quiescence-timeout',
        `PM2 process ${role.processName} did not reach quiescence`,
      );
    }
    await Bun.sleep(100);
  }
}

/** Stops every declared role of a stand and confirms full quiescence before returning. */
export async function stopStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<void> {
  for (const role of stand.roles) {
    if (role.kind === 'systemd') await stopSystemdRole(role, options);
    else if (role.kind === 'pm2') await stopPm2Role(role, stand.projectRoot, options);
    else await stopPidfileRole(role, options.pidfile);
  }
}

async function startSystemdRole(
  role: SystemdRole,
  options: RoleControlOptions,
): Promise<void> {
  const systemctl = options.systemctlCommand ?? 'systemctl';
  const result = await runFiniteCommand({
    argv: [systemctl, 'start', role.unit],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 } },
    timeoutMs: role.startTimeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-start-failed',
      `systemctl start ${role.unit} exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const deadline = Date.now() + role.startTimeoutMs;
  for (;;) {
    const observed = await inspectSystemdRole(role, options);
    if (observed.observation.status === 'running' && observed.activeState === 'active') {
      return;
    }
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-start-failed',
        `systemd unit ${role.unit} did not reach active running state within ${role.startTimeoutMs}ms`,
      );
    }
    await Bun.sleep(100);
  }
}

async function startPm2Role(role: Pm2Role, projectRoot: string): Promise<void> {
  const result = await runFiniteCommand({
    argv: [role.pm2Command ?? 'pm2', 'start', role.processName],
    cwd: projectRoot,
    environment: role.pm2Home
      ? ambientEnvironmentWith({ PM2_HOME: role.pm2Home })
      : 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 32_768 } },
    timeoutMs: role.startTimeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-start-failed',
      `pm2 start ${role.processName} exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const deadline = Date.now() + role.startTimeoutMs;
  for (;;) {
    const observed = await inspectPm2Role(role, projectRoot);
    if (observed.observation.status === 'running' && observed.allOnline) return;
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-start-failed',
        `PM2 process ${role.processName} did not reach online running state within ${role.startTimeoutMs}ms`,
      );
    }
    await Bun.sleep(100);
  }
}

/** Starts every declared role of a stand and confirms it reaches running state. */
export async function startStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<void> {
  for (const role of stand.roles) {
    if (role.kind === 'systemd') await startSystemdRole(role, options);
    else if (role.kind === 'pm2') await startPm2Role(role, stand.projectRoot);
    else await startPidfileRole(role, stand.projectRoot, options.pidfile);
  }
}

async function probeUrl(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.status >= 200 && response.status < 400;
  } catch {
    // tolerates: endpoint is still starting; caller retries until probe deadline expires.
    return false;
  }
}

/** Verifies all declared readiness and external URLs respond with HTTP 2xx/3xx within the deadline. */
export async function verifyStandReadinessAndRoutes(input: {
  readinessUrls: readonly string[];
  externalUrls: readonly string[];
  timeoutMs: number;
  intervalMs: number;
}): Promise<string[]> {
  const urls = [...new Set([...input.readinessUrls, ...input.externalUrls])];
  if (urls.length === 0) return [];
  const deadline = Date.now() + input.timeoutMs;
  for (const url of urls) {
    let ok = false;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (await probeUrl(url, Math.min(5_000, remaining))) {
        ok = true;
        break;
      }
      if (Date.now() + input.intervalMs >= deadline) break;
      await Bun.sleep(input.intervalMs);
    }
    if (!ok) {
      throw new DevStandError(
        'readiness-failed',
        `stand endpoint did not become ready within ${input.timeoutMs}ms: ${url}`,
      );
    }
  }
  return urls;
}
