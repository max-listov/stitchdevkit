import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { isMissing } from '../../../../src/fs-presence.ts';
import type { NodeAppCondition } from '../../contract/node-contract-shape.ts';
import type { StageCapture } from '../../engine/command.ts';
import type { HostAppRow, HostAppsSnapshot } from '../../host-apps/contract.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../../host-apps/driver-contract.ts';
import { readFailureJournal } from '../../host-apps/failure-journal.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import { inspectNodeRuntimes } from '../../runtime/node-runtime-inventory.ts';
import { readBootIdentity } from '../../system/boot-identity.ts';
import { readNodePortMap } from '../port-map.ts';
import { readNodeRoutes } from '../route/routes-read.ts';
import { readAppsLastControl } from './app-last-control.ts';
import { resolveAppRuntimeInfo } from './runtime-info.ts';
import type {
  AppsSectionDataWriter,
  NodeSectionDataWriter,
} from './section-contracts.ts';

const NODE_CONTRACT_CAPABILITIES: readonly { id: string; version: number }[] = [
  { id: 'node-snapshot-read', version: 1 },
  { id: 'node-events-read', version: 1 },
  { id: 'node-target-log-read', version: 1 },
  { id: 'node-route-logs-read', version: 1 },
  { id: 'node-release-history-read', version: 1 },
  /* What the history is asked beside its releases: `failureNotes`, `upcoming`, `packages` and the `logs` of one. */
  { id: 'release-failure-notes', version: 1 },
  { id: 'release-upcoming', version: 1 },
  { id: 'release-packages', version: 1 },
  { id: 'release-logs', version: 1 },
  { id: 'host-apps-snapshot', version: 4 },
  { id: 'host-app-failure-read', version: 1 },
  { id: 'host-apps-presentation-asset-read', version: 1 },
  { id: 'node-targets-read', version: 1 },
  { id: 'node-release-observation-read', version: 1 },
  { id: 'node-dev-stands-read', version: 1 },
  { id: 'node-traffic-switch-read', version: 1 },
  { id: 'snapshot-gzip', version: 1 },
  { id: 'ignored-fields', version: 1 },
];

/** A node tells its releases by itself only where its profile names the topic and the socket it goes out on. */
function contractCapabilities(
  profile: HostAppsProfile | null,
): { id: string; version: number }[] {
  const transport = profile?.releaseLifecycleTransport;
  const isTelling =
    profile?.releaseLifecycleTopic !== undefined &&
    transport !== undefined &&
    'socketPath' in transport;
  return [
    ...NODE_CONTRACT_CAPABILITIES.map((capability) => ({ ...capability })),
    ...(isTelling ? [{ id: 'node-release-news', version: 1 }] : []),
  ];
}

export interface SnapshotContext {
  readonly profileFile?: string;
  readonly profile: HostAppsProfile | null;
  readonly stateRoot: string;
  readonly catalogFile: string;
  /** Where this machine's publications are journaled (`publication-observe`). */
  readonly publicationRoot: string;
  readonly devkitVersion: string;
  readonly observedAt: string;
  readonly now: () => Date;
  readonly driver?: HostAppsDriver;
  readonly capture?: StageCapture;
  readonly readHostAppsSnapshot: () => Promise<HostAppsSnapshot>;
  readonly readObservationState?: () => Promise<{
    state: import('../observation/release-state-schema.ts').IndexState;
  }>;
  readonly maxConcurrentReads: number;
  readonly maxWaitingReads: number;
  readonly maxSnapshotBytes: number;
}

export function mapHostAppCondition(state: HostAppRow['state']): NodeAppCondition {
  switch (state) {
    case 'running':
    case 'scheduled':
      return 'serving';
    case 'starting':
      return 'transitional';
    case 'stopped':
    case 'failed':
    case 'crash-looping':
    case 'degraded':
      return 'not-serving';
    case 'missing':
    case 'retired':
      return 'absent';
    default:
      return 'unknown';
  }
}

function mapAppState(
  state: HostAppRow['state'],
): AppsSectionDataWriter['items'][number]['state'] {
  switch (state) {
    case 'running':
    case 'starting':
    case 'stopped':
    case 'failed':
    case 'degraded':
    case 'scheduled':
    case 'missing':
    case 'observer-unknown':
      return state;
    case 'crash-looping':
      return 'failed';
    default:
      return 'observer-unknown';
  }
}

function mapIncident(
  row: HostAppRow,
): AppsSectionDataWriter['items'][number]['incident'] {
  if (row.state === 'crash-looping') return 'crash-loop';
  const raw = row.incident;
  if (!raw) return 'none';
  if (raw === 'operator-stopped') return 'operator-stopped';
  if (raw.includes('oom')) return 'oom-killed';
  if (raw.includes('start-limit')) return 'start-limit';
  if (raw.includes('crash')) return 'crash-loop';
  if (raw.includes('probe')) return 'probe-failed';
  if (raw.includes('missing')) return 'missing-unit';
  if (raw.includes('drift')) return 'policy-drift';
  if (raw.includes('fail') || raw.includes('exit')) return 'failed-exit';
  return 'unknown';
}

function mapEnvironment(raw: string | undefined): NodeSectionDataWriter['environment'] {
  switch (raw) {
    case 'production':
    case 'staging':
    case 'development':
    case 'preview':
    case 'local':
      return raw;
    default:
      return 'local';
  }
}

export async function loadSnapshotProfile(
  profileFile?: string,
): Promise<HostAppsProfile | null> {
  try {
    return await readHostAppsProfile(profileFile ? { profileFile } : {});
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readHostBootedAt(now: Date): Promise<string | null> {
  if (process.platform === 'linux') {
    try {
      const statText = await readFile('/proc/stat', 'utf8');
      const match = /^btime\s+(\d+)\b/m.exec(statText);
      const btimeSec = match?.[1] ? Number(match[1]) : Number.NaN;
      if (Number.isSafeInteger(btimeSec) && btimeSec > 0) {
        return new Date(btimeSec * 1_000).toISOString();
      }
    } catch {
      // tolerates: restricted /proc falls back to coarse uptime calculation.
    }
  }
  const uptimeSec = os.uptime();
  if (!Number.isFinite(uptimeSec) || uptimeSec < 0) return null;
  const approxSec = Math.floor((now.getTime() - uptimeSec * 1_000) / 1_000);
  return new Date(approxSec * 1_000).toISOString();
}

export async function buildNodeSection(
  context: SnapshotContext,
): Promise<{ data: NodeSectionDataWriter; bootId: string | null }> {
  let bootId: string | null = null;
  try {
    bootId = await readBootIdentity(process.platform);
  } catch {
    // tolerates: boot identity unavailable on restricted or non-standard hosts leaves bootId null.
    bootId = null;
  }
  const bootedAt = await readHostBootedAt(context.now());

  let runtimes: NodeSectionDataWriter['runtimes'] = [];
  try {
    const inspected = await inspectNodeRuntimes(context.stateRoot);
    if (inspected.status === 'ok') {
      runtimes = inspected.runtimes.map((entry) => ({
        kind: entry.id,
        version: entry.version,
        executable: entry.executable,
      }));
    }
  } catch {
    // tolerates: runtime inventory failure reports an empty runtime list without failing node section.
    runtimes = [];
  }

  const platform: NodeSectionDataWriter['platform'] =
    process.platform === 'darwin' ? 'darwin' : 'linux';
  const supervisor: NodeSectionDataWriter['supervisor'] =
    context.profile?.mode === 'systemd'
      ? 'systemd'
      : platform === 'darwin'
        ? 'launchd'
        : 'none';

  const data: NodeSectionDataWriter = {
    nodeId: context.profile?.nodeId ?? os.hostname(),
    environment: mapEnvironment(context.profile?.environment),
    hostname: os.hostname(),
    bootId,
    bootedAt,
    devkitVersion: context.devkitVersion,
    platform,
    arch: process.arch,
    supervisor,
    capabilities: contractCapabilities(context.profile),
    limits: {
      maxConcurrentReads: context.maxConcurrentReads,
      maxWaitingReads: context.maxWaitingReads,
      maxSnapshotBytes: context.maxSnapshotBytes,
    },
    runtimes,
    observedAt: context.observedAt,
  };
  return { data, bootId };
}

type LastFailureKind = NonNullable<
  AppsSectionDataWriter['items'][number]['lastFailure']
>['kind'];

function projectDeploymentRoutes(
  row: HostAppRow,
  routesResult: Awaited<ReturnType<typeof readNodeRoutes>> | null,
): AppsSectionDataWriter['items'][number]['routes'] {
  const deploymentRoutes: AppsSectionDataWriter['items'][number]['routes'] = [];
  if (row.routes && row.routes.length > 0) {
    for (const declared of row.routes) {
      const binding = declared.switchBinding;
      const brokenSwitch =
        binding.status === 'missing' ||
        binding.status === 'target-mismatch' ||
        binding.status === 'host-conflict';
      for (const domain of declared.domains) {
        deploymentRoutes.push({
          domain,
          target: row.identity.targetId,
          status: brokenSwitch ? 'inactive' : 'active',
          routeId: declared.routeId,
          pathPrefix: declared.pathPrefix,
          upstream: declared.upstream,
          switchStatus: binding.status,
          switchService: binding.service,
          switchActiveTarget: binding.activeTarget,
          switchHosts: [...binding.hosts],
          switchDetail: binding.detail ?? null,
        });
      }
    }
    return deploymentRoutes;
  }
  if (row.management !== 'release' || !routesResult) return deploymentRoutes;
  const declaredForTarget = routesResult.declared.filter(
    (route) =>
      route.identity.projectId === row.identity.projectId &&
      route.identity.deploymentId === row.identity.deploymentId &&
      route.identity.environment === row.identity.environment &&
      route.targetId === row.identity.targetId,
  );
  if (declaredForTarget.length > 0) {
    for (const declared of declaredForTarget) {
      const binding = declared.switchBinding;
      const brokenSwitch =
        binding !== undefined &&
        (binding.status === 'missing' ||
          binding.status === 'target-mismatch' ||
          binding.status === 'host-conflict');
      for (const domain of declared.domains) {
        deploymentRoutes.push({
          domain,
          target: row.identity.targetId,
          status: brokenSwitch ? 'inactive' : 'active',
          routeId: declared.routeId,
          pathPrefix: declared.pathPrefix,
          upstream: declared.upstream,
          switchStatus: binding?.status ?? null,
          switchService: binding?.service ?? null,
          switchActiveTarget: binding?.activeTarget ?? null,
          switchHosts: binding ? [...binding.hosts] : [],
          switchDetail: binding?.detail ?? null,
        });
      }
    }
    return deploymentRoutes;
  }
  for (const route of routesResult.registry.routes) {
    if (
      route.identity.projectId === row.identity.projectId &&
      route.identity.deploymentId === row.identity.deploymentId &&
      route.identity.environment === row.identity.environment
    ) {
      for (const domain of route.domains) {
        deploymentRoutes.push({
          domain,
          target: row.identity.targetId,
          status: 'active',
          routeId: route.routeId,
          pathPrefix: '/',
          upstream: route.upstream,
          switchStatus: null,
          switchService: null,
          switchActiveTarget: null,
          switchHosts: [],
          switchDetail: null,
        });
      }
    }
  }
  return deploymentRoutes;
}

export async function buildAppsSection(
  context: SnapshotContext,
  snapshot: HostAppsSnapshot,
): Promise<AppsSectionDataWriter> {
  const unitNames = [
    ...new Set(
      snapshot.rows
        .map((row) => row.unit)
        .filter((unit): unit is string => typeof unit === 'string' && unit.length > 0),
    ),
  ];

  let liveUnits: ReadonlyMap<string, HostAppsSystemdObservation> = new Map();
  if (context.driver && unitNames.length > 0) {
    try {
      if (context.driver.observeMany) {
        liveUnits = await context.driver.observeMany(unitNames);
      } else {
        const driver = context.driver;
        const pairs = await Promise.all(
          unitNames.map(
            async (unit): Promise<[string, HostAppsSystemdObservation] | null> => {
              try {
                return [unit, await driver.observe(unit)];
              } catch {
                // tolerates: single unit observation failure falls back to row data.
                return null;
              }
            },
          ),
        );
        const map = new Map<string, HostAppsSystemdObservation>();
        for (const pair of pairs) if (pair) map.set(pair[0], pair[1]);
        liveUnits = map;
      }
    } catch {
      // tolerates: batch live unit observation failure falls back cleanly to host-apps snapshot rows.
      liveUnits = new Map();
    }
  }

  const unavailableFailureJournal: { status: 'unavailable' } = { status: 'unavailable' };
  const [portMap, routesResult, failuresJournal, lastControl] = await Promise.all([
    // tolerates: unreadable auxiliary port map omits port annotations without failing apps section.
    readNodePortMap({ stateRoot: context.stateRoot }).catch(() => null),
    context.profile
      ? // tolerates: unreadable auxiliary route registry omits route annotations without failing apps section.
        readNodeRoutes({ profile: context.profile }).catch(() => null)
      : Promise.resolve(null),
    // tolerates: unreadable failure journal omits lastFailure without failing apps section.
    readFailureJournal(context.stateRoot).catch(() => unavailableFailureJournal),
    // tolerates: an unreadable control journal omits lastControl without failing apps section.
    readAppsLastControl(context.stateRoot).catch(() => null),
  ]);

  const latestFailureBySelector = new Map<
    string,
    { at: string; kind: LastFailureKind }
  >();
  if (failuresJournal.status === 'ok') {
    for (const event of failuresJournal.events) {
      if (event.kind === 'new-invocation') continue;
      const key = `${event.identity.projectId}/${event.identity.deploymentId}/${event.identity.environment}:${event.identity.targetId}`;
      const mappedKind: LastFailureKind =
        event.kind === 'oom-kill'
          ? 'oom-killed'
          : event.exitCode === 'killed'
            ? 'signal'
            : event.exitCode === 'exited'
              ? 'exit-nonzero'
              : 'crash';
      latestFailureBySelector.set(key, { at: event.occurredAt, kind: mappedKind });
    }
  }

  const items = await Promise.all(
    snapshot.rows.map(async (row): Promise<AppsSectionDataWriter['items'][number]> => {
      const unit = row.unit ?? row.process;
      const live = row.unit ? liveUnits.get(row.unit) : undefined;
      const pid = live?.pid ?? (typeof row.pid === 'number' ? Math.round(row.pid) : null);
      const runtime = await resolveAppRuntimeInfo({
        pid,
        execStartPath: live?.execStartPath ?? null,
        capture: context.capture,
      });

      const ioRead = live?.ioReadBytes ?? null;
      const ioWrite = live?.ioWriteBytes ?? null;
      const cpuExact =
        live?.cpuUsageNSec !== undefined && live.cpuUsageNSec !== null
          ? live.cpuUsageNSec.toString()
          : row.cpuUsageNSecExact;
      const memCurrent =
        live?.memoryCurrentBytes ??
        (typeof row.memoryCurrentBytes === 'number'
          ? Math.round(row.memoryCurrentBytes)
          : null);

      const deploymentPorts: AppsSectionDataWriter['items'][number]['ports'] = [];
      if (row.management === 'release' && portMap) {
        for (const reservation of portMap.deployments) {
          if (
            reservation.identity.projectId === row.identity.projectId &&
            reservation.identity.deploymentId === row.identity.deploymentId &&
            reservation.identity.environment === row.identity.environment
          ) {
            deploymentPorts.push({
              role: row.identity.targetId,
              port: reservation.port,
              standbyPort: reservation.standbyPort,
              protocol: 'tcp',
            });
          }
        }
      }

      const deploymentRoutes = projectDeploymentRoutes(row, routesResult);

      const lastFail = latestFailureBySelector.get(row.selector);
      const source: AppsSectionDataWriter['items'][number]['source'] =
        row.management === 'declared'
          ? 'dev-stand'
          : row.management === 'ad-hoc'
            ? 'ad-hoc'
            : 'release';

      const activeEnteredAt =
        live?.activeEnteredAt ??
        (typeof row.uptimeMs === 'number' && row.uptimeMs >= 0
          ? new Date(
              Date.parse(snapshot.capturedAt) - Math.round(row.uptimeMs),
            ).toISOString()
          : null);

      return {
        deployment: {
          schemaVersion: 1,
          projectId: row.identity.projectId,
          deploymentId: row.identity.deploymentId,
          environment: row.identity.environment,
        },
        role: row.identity.targetId,
        selector: row.selector,
        alias: row.alias ?? null,
        unit,
        source,
        management: row.management,
        presentation: row.presentation
          ? {
              icon: row.presentation.icon,
              asset: row.presentation.asset
                ? row.presentation.asset.status === 'available'
                  ? {
                      status: 'available',
                      sha256: row.presentation.asset.sha256,
                      bytes: row.presentation.asset.bytes,
                      mediaType: row.presentation.asset.mediaType,
                    }
                  : {
                      status: 'unavailable',
                      reason: row.presentation.asset.reason,
                    }
                : null,
            }
          : null,
        productRelease: row.productRelease?.version ?? null,
        releaseSha: row.releaseSha === '0'.repeat(40) ? null : row.releaseSha,
        repositoryId: row.repositoryId ?? null,
        state: mapAppState(row.state),
        condition: mapHostAppCondition(row.state),
        incident: mapIncident(row),
        restarts:
          live?.restarts ??
          (typeof row.restarts === 'number' ? Math.round(row.restarts) : null),
        nextRestartDelayMs:
          live?.nextRestartDelayMs !== undefined && live.nextRestartDelayMs !== null
            ? Math.round(live.nextRestartDelayMs)
            : typeof row.nextRestartDelayMs === 'number'
              ? Math.round(row.nextRestartDelayMs)
              : null,
        invocationId: live?.invocationId ?? row.instance?.invocationId ?? null,
        activeEnteredAt,
        mainPid: pid,
        workingDirectory: live?.workingDirectory ?? null,
        runtime,
        metrics: {
          cpuUsageNSec: cpuExact,
          memoryCurrentBytes: memCurrent,
          memoryPeakBytes:
            live?.memoryPeakBytes ??
            (typeof row.memoryPeakBytes === 'number'
              ? Math.round(row.memoryPeakBytes)
              : null),
          memoryLimitBytes:
            live?.memoryLimitBytes ??
            (typeof row.memoryLimitBytes === 'number'
              ? Math.round(row.memoryLimitBytes)
              : null),
          tasksCurrent:
            live?.tasksCurrent ??
            (typeof row.tasksCurrent === 'number' ? Math.round(row.tasksCurrent) : null),
          tasksMax: live?.tasksMax ?? null,
          ioReadBytes: ioRead === null ? null : ioRead.toString(),
          ioWriteBytes: ioWrite === null ? null : ioWrite.toString(),
          metricEvidence: {
            cpuUsageNSec:
              cpuExact === null
                ? {
                    status: 'unavailable',
                    reason:
                      row.metricEvidence.cpuUsageNSec.source === 'launchd-ps'
                        ? 'launchd-ps-unavailable'
                        : 'cgroup-cpu-not-set',
                  }
                : {
                    status: 'available',
                    reason:
                      row.metricEvidence.cpuUsageNSec.source === 'launchd-ps'
                        ? 'launchd-ps'
                        : 'systemd-cgroup',
                  },
            memoryCurrentBytes:
              memCurrent === null
                ? {
                    status: 'unavailable',
                    reason:
                      row.metricEvidence.memoryCurrentBytes.source === 'launchd-ps'
                        ? 'launchd-ps-unavailable'
                        : 'cgroup-memory-not-set',
                  }
                : {
                    status: 'available',
                    reason:
                      row.metricEvidence.memoryCurrentBytes.source === 'launchd-ps'
                        ? 'launchd-ps'
                        : 'systemd-cgroup',
                  },
            ioReadBytes:
              ioRead === null
                ? { status: 'unavailable', reason: 'cgroup-io-accounting-unavailable' }
                : { status: 'available', reason: 'systemd-cgroup' },
            ioWriteBytes:
              ioWrite === null
                ? { status: 'unavailable', reason: 'cgroup-io-accounting-unavailable' }
                : { status: 'available', reason: 'systemd-cgroup' },
          },
        },
        ports: deploymentPorts,
        routes: deploymentRoutes,
        probe: {
          status:
            row.state === 'running'
              ? 'healthy'
              : row.state === 'degraded'
                ? 'unhealthy'
                : 'not-configured',
          checkedAt: null,
          kind: row.healthProbe?.kind ?? null,
          path: row.healthProbe?.path ?? null,
          url: row.healthProbe?.url ?? null,
        },
        lastFailure: lastFail
          ? {
              at: lastFail.at,
              kind: lastFail.kind,
              ref: {
                operation: 'host-app-failure-read',
                input: { target: row.selector, after: null, limit: 20 },
              },
            }
          : null,
        lastControl:
          (row.unit ? lastControl?.byUnit.get(row.unit) : undefined) ??
          lastControl?.bySelector.get(row.selector) ??
          null,
      };
    }),
  );

  items.sort((left, right) => left.selector.localeCompare(right.selector));
  return { items };
}
