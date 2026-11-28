import { z } from 'zod';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { GitShaSchema } from '../../../../src/index.ts';
import {
  type ProcessInstanceTiming,
  sameInstance,
  unixEpochStartTime,
} from '../../process/process-binding.ts';
import type { HostAppIdentity, HostAppRow } from '../contract.ts';
import type { HostAppProcessInstance } from '../process-instance.ts';
import type { HostAppsProfile } from '../profile.ts';
import { valueEvidence } from '../row-projection.ts';
import { pm2ProcessScope, samePm2ProcessScope } from './scope.ts';

const ZERO_SHA = '0'.repeat(40);

const Pm2ProcessSchema = z
  .object({
    name: z.string().min(1).max(256),
    pid: z.number().int().nonnegative().optional(),
    pm_id: z.number().int().nonnegative(),
    monit: z
      .object({
        memory: z.number().nonnegative().optional(),
        cpu: z.number().nonnegative().optional(),
      })
      .loose(),
    pm2_env: z
      .object({
        status: z.string().min(1),
        restart_time: z.number().int().nonnegative(),
        pm_uptime: z.number().int().nonnegative(),
        pm_out_log_path: z.string().startsWith('/').max(4096).optional(),
        /** The directory the process runs in; its passport names the process's project. */
        pm_cwd: z.string().startsWith('/').max(4096).optional(),
        pm_err_log_path: z.string().startsWith('/').max(4096).optional(),
        DEVKIT_RELEASE_SHA: GitShaSchema.optional(),
        DEVKIT_RELEASE_ROOT: z.string().startsWith('/').optional(),
        axm_options: z.object({ isModule: z.boolean().optional() }).loose().optional(),
      })
      .loose(),
  })
  .loose()
  .superRefine((process, context) => {
    if (process.pm2_env.status === 'online' && !(process.pid && process.pid > 0)) {
      context.addIssue({
        code: 'custom',
        path: ['pid'],
        message: 'An online PM2 process must report a positive pid',
      });
    }
  });
export type Pm2HostProcess = z.infer<typeof Pm2ProcessSchema>;

/** What PM2 `monit` measured of a process; a figure PM2 did not report stays `null`, never zero. */
export function pm2HostMonit(process: Pm2HostProcess): {
  cpuPercent: number | null;
  memoryCurrentBytes: number | null;
} {
  return {
    cpuPercent: process.monit.cpu ?? null,
    memoryCurrentBytes: process.monit.memory ?? null,
  };
}

export function pm2HostInstance(process: Pm2HostProcess): HostAppProcessInstance {
  return {
    kind: 'pm2',
    ...(pm2ProcessScope(process) ? { scope: pm2ProcessScope(process) } : {}),
    managerId: process.pm_id,
    pid: process.pid ?? null,
    startedAt: process.pm2_env.pm_uptime,
    restarts: process.pm2_env.restart_time,
  };
}

/**
 * What a PM2 process is, without what it is doing this second.
 *
 * The inventory revision used to digest the whole `pm2 jlist` row, and that row
 * carries `monit` and a live environment: the revision changed on every read of an
 * unchanged node, so nothing downstream could tell "the same processes" from "new
 * ones". A restart still moves it — pid, status, restart count and start time are
 * all here.
 */
export function pm2InventoryFacts(process: Pm2HostProcess) {
  return {
    name: process.name,
    ...(pm2ProcessScope(process) ? { scope: pm2ProcessScope(process) } : {}),
    pmId: process.pm_id,
    pid: process.pid ?? null,
    status: process.pm2_env.status,
    restartTime: process.pm2_env.restart_time,
    startedAt: process.pm2_env.pm_uptime,
    releaseSha: process.pm2_env.DEVKIT_RELEASE_SHA ?? null,
    releaseRoot: process.pm2_env.DEVKIT_RELEASE_ROOT ?? null,
  };
}

/** Invalid rows remain evidence, not silently missing processes. */
export function inspectPm2HostProcesses(raw: unknown): {
  processes: Pm2HostProcess[];
  rejected: { index: number; name: string | null }[];
} {
  const rows = z.array(z.unknown()).parse(raw);
  const processes: Pm2HostProcess[] = [];
  const rejected: { index: number; name: string | null }[] = [];
  for (const [index, row] of rows.entries()) {
    const parsed = Pm2ProcessSchema.safeParse(row);
    if (parsed.success) {
      if (parsed.data.pm2_env.axm_options?.isModule !== true) processes.push(parsed.data);
    } else {
      const identity = z.object({ name: z.string().min(1).max(256) }).safeParse(row);
      rejected.push({ index, name: identity.success ? identity.data.name : null });
    }
  }
  processes.sort(
    (left, right) => left.name.localeCompare(right.name) || left.pm_id - right.pm_id,
  );
  return { processes, rejected };
}

/** The passport project of each working directory, as `pm2PassportProjects` read them. */
export type Pm2PassportProjects = ReadonlyMap<string, string>;

/**
 * Which process this is, among everything the node's PM2 daemons hold.
 *
 * A process number is unique inside one daemon, and a node may run several (`observedScopes`).
 * The identity therefore names the daemon once, in whichever half does not already: a process
 * without a passport is a project of its own, `pm2-<digest>` of its daemon and its name, and its
 * number alone tells it from its cluster siblings; a process whose directory declares a project
 * shares that project with processes of every daemon, so its target carries the daemon,
 * `pm2-<scope digest>-<pm_id>`. A process with no passport keeps the selector it always had.
 */
function processIdentity(
  profile: HostAppsProfile,
  process: Pm2HostProcess,
  projects: Pm2PassportProjects,
): HostAppIdentity {
  const scope = pm2ProcessScope(process);
  const passportProject = process.pm2_env.pm_cwd
    ? projects.get(process.pm2_env.pm_cwd)
    : undefined;
  const deploymentId = profile.nodeId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  if (passportProject === undefined) {
    const digest = sha256Hex(
      scope
        ? JSON.stringify([scope.managerScope, scope.osUid, process.name])
        : process.name,
    ).slice(0, 16);
    return {
      schemaVersion: 1,
      projectId: `pm2-${digest}`,
      deploymentId,
      environment: profile.environment,
      targetId: `pm2-${process.pm_id}`,
    };
  }
  const scopeDigest = scope
    ? sha256Hex(JSON.stringify([scope.managerScope, scope.osUid])).slice(0, 16)
    : undefined;
  return {
    schemaVersion: 1,
    projectId: passportProject,
    deploymentId,
    environment: profile.environment,
    targetId: scopeDigest
      ? `pm2-${scopeDigest}-${process.pm_id}`
      : `pm2-${process.pm_id}`,
  };
}

function processState(status: string): HostAppRow['state'] {
  if (status === 'online') return 'running';
  if (status === 'launching' || status === 'waiting restart') return 'starting';
  if (status === 'errored') return 'failed';
  /* PM2 holds it and it does not run: not `missing`, which says the manager has no such process. */
  if (status === 'stopped' || status === 'stopping') return 'stopped';
  return 'degraded';
}

export function pm2HostProcessRow(
  profile: HostAppsProfile,
  process: Pm2HostProcess,
  nowMs: number,
  projects: Pm2PassportProjects = new Map(),
): HostAppRow {
  const identity = processIdentity(profile, process, projects);
  const capturedAt = new Date(nowMs).toISOString();
  const monit = pm2HostMonit(process);
  const unsupported = {
    status: 'unsupported',
    source: 'pm2-process',
    capturedAt,
    sampleWindowMs: null,
  } satisfies HostAppRow['metricEvidence']['cpuUsageNSec'];
  return {
    identity,
    selector: `${identity.projectId}/${identity.deploymentId}/${identity.environment}/${identity.targetId}`,
    alias: process.name,
    process: 'main',
    state: processState(process.pm2_env.status),
    incident:
      process.pm2_env.status === 'online' ? null : `pm2-${process.pm2_env.status}`,
    releaseSha: process.pm2_env.DEVKIT_RELEASE_SHA ?? ZERO_SHA,
    activeReleaseSha: process.pm2_env.DEVKIT_RELEASE_SHA ?? ZERO_SHA,
    binding:
      process.pm2_env.DEVKIT_RELEASE_SHA && process.pm2_env.DEVKIT_RELEASE_ROOT
        ? {
            status: 'verified',
            releaseSha: process.pm2_env.DEVKIT_RELEASE_SHA,
            releaseRoot: process.pm2_env.DEVKIT_RELEASE_ROOT,
            outputs: {},
          }
        : null,
    unit: null,
    instance: pm2HostInstance(process),
    pid: process.pid || null,
    uptimeMs:
      process.pm2_env.pm_uptime > 0
        ? Math.max(0, nowMs - process.pm2_env.pm_uptime)
        : null,
    restarts: process.pm2_env.restart_time,
    cpuUsageNSec: null,
    cpuUsageNSecExact: null,
    cpuPercent: monit.cpuPercent,
    memoryCurrentBytes: monit.memoryCurrentBytes,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: unsupported,
      cpuPercent: valueEvidence(monit.cpuPercent, 'pm2-process', capturedAt),
      memoryCurrentBytes: valueEvidence(
        monit.memoryCurrentBytes,
        'pm2-process',
        capturedAt,
      ),
      memoryPeakBytes: unsupported,
      memoryHighBytes: unsupported,
      memoryLimitBytes: unsupported,
      tasksCurrent: unsupported,
    },
    contract: 'pm2',
  };
}

export function matchingPm2HostProcesses(input: {
  profile: HostAppsProfile;
  rows: HostAppRow[];
  processes: Pm2HostProcess[];
  target: string;
  /** The projects the rows were built with, so a process is matched by the selector it was shown. */
  projects?: Pm2PassportProjects;
}): Pm2HostProcess[] {
  const selectors = new Set(
    input.rows
      .filter(
        (row) =>
          row.selector === input.target ||
          row.alias === input.target ||
          `${row.alias}/${row.process}` === input.target,
      )
      .map((row) => row.selector),
  );
  return input.processes.filter((process) =>
    selectors.has(pm2HostProcessRow(input.profile, process, 0, input.projects).selector),
  );
}

function pm2InstanceTiming(process: Pm2HostProcess): ProcessInstanceTiming {
  return {
    pid: process.pid,
    restartCount: process.pm2_env.restart_time,
    startedAt: process.pm2_env.pm_uptime,
    startTime: unixEpochStartTime(process.pm2_env.pm_uptime),
  };
}

/**
 * The same PM2 run of the same process: the manager and the process are the same, and the run
 * is, by the comparison every supervisor shares.
 */
export function samePm2HostInstance(
  left: Pm2HostProcess,
  right: Pm2HostProcess,
): boolean {
  return (
    samePm2ProcessScope(left, right) &&
    left.name === right.name &&
    left.pm_id === right.pm_id &&
    sameInstance(pm2InstanceTiming(left), pm2InstanceTiming(right))
  );
}
