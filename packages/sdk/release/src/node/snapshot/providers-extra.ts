import {
  gateFreshnessIndexDir,
  readNodeGateIndex,
} from '../../../../src/gate-freshness-index.ts';
import type { HostAppsSnapshot } from '../../host-apps/contract.ts';
import { readNodeThirdPartyDeclarations } from '../../runtime/driver/third-party.ts';
import { readNodeUnitDeclarations } from '../../runtime/target/unit-declarations.ts';
import type { TrafficSwitchMetricsResponse } from '../../traffic-switch/contract.ts';
import type { TrafficSwitchNodeReport } from '../../traffic-switch/node-report.ts';
import type { NodeDevStandsReadResult } from '../dev-stands/contract.ts';
import { projectTrafficSwitchMetricsToL7 } from '../route-logs/metrics.ts';
import { buildNodeRouteAttributionIndex } from '../route-logs/route-index.ts';
import {
  attributeHostUnits,
  type ListSystemdUnits,
  listSystemdUnitsDefault,
  type ReadUnitBootStarts,
  readUnitBootStartsDefault,
} from './host-units.ts';
import type { SnapshotContext } from './providers-core.ts';
import type {
  AppsSectionDataWriter,
  MemorySectionDataWriter,
} from './section-contracts.ts';
import type {
  GateSectionDataWriter,
  ScheduledSectionDataWriter,
  StandsSectionDataWriter,
  TrafficSwitchSectionDataWriter,
  UnitsSectionDataWriter,
} from './section-contracts-extra.ts';

export interface ExtraProvidersOptions {
  readonly gateIndexDir?: string;
  readonly readDevStands?: () => Promise<NodeDevStandsReadResult>;
  readonly readTrafficSwitch?: () => Promise<TrafficSwitchNodeReport>;
  readonly readTrafficSwitchMetrics?: () => Promise<TrafficSwitchMetricsResponse | null>;
  readonly listSystemdUnits?: ListSystemdUnits;
  readonly readUnitBootStarts?: ReadUnitBootStarts;
}

export async function buildGateSection(
  context: SnapshotContext,
  extra: ExtraProvidersOptions,
): Promise<GateSectionDataWriter> {
  const indexDir = extra.gateIndexDir ?? gateFreshnessIndexDir(context.stateRoot);
  const rawEntries = await readNodeGateIndex(indexDir);
  const nowMs = context.now().getTime();
  return {
    indexPath: indexDir,
    entries: rawEntries.map((entry) => {
      const expiresAt = entry.expiresAt ?? null;
      const expired = expiresAt !== null && Date.parse(expiresAt) <= nowMs;
      return {
        key: entry.key,
        projectId: entry.projectId,
        repositoryId: entry.repositoryId,
        gitSha: entry.gitSha,
        gate: entry.gate,
        verdict: expired ? 'stale' : entry.verdict,
        recordedAt: entry.recordedAt,
        fresh: entry.verdict === 'pass' && !expired,
        expiresAt,
        durationMs: entry.durationMs,
      };
    }),
  };
}

export async function buildStandsSection(
  _context: SnapshotContext,
  extra: ExtraProvidersOptions,
  joins: {
    readonly memory: MemorySectionDataWriter | null;
    readonly apps: AppsSectionDataWriter | null;
  },
): Promise<
  | { status: 'ok'; data: StandsSectionDataWriter }
  | { status: 'not-applicable'; reason: 'not-declared' }
> {
  if (!extra.readDevStands) {
    return { status: 'not-applicable', reason: 'not-declared' };
  }
  const devStands = await extra.readDevStands();
  const appByUnit = new Map((joins.apps?.items ?? []).map((item) => [item.unit, item]));
  const activePauseByUnit = new Map<string, string>();
  if (joins.memory) {
    for (const pause of joins.memory.pauses) {
      if (pause.active) activePauseByUnit.set(pause.unit, pause.reason);
    }
  }
  const bootStarts = await (extra.readUnitBootStarts ?? readUnitBootStartsDefault)(
    devStands.stands.flatMap((stand) =>
      stand.roles.map(
        (role) => role.unit ?? role.processName ?? `${stand.id}-${role.id}`,
      ),
    ),
    // tolerates: a node that cannot say what starts at boot answers `startsAtBoot: null` per role.
  ).catch((): ReadonlyMap<string, boolean | null> => new Map());
  const items: StandsSectionDataWriter['items'] = [];
  for (const stand of devStands.stands) {
    for (const role of stand.roles) {
      const unit = role.unit ?? role.processName ?? `${stand.id}-${role.id}`;
      const pauseReason = activePauseByUnit.get(unit) ?? null;
      const paused = pauseReason !== null;
      const running = role.status === 'running';
      const isTimer = unit.endsWith('.timer');
      const state: StandsSectionDataWriter['items'][number]['state'] = paused
        ? 'paused'
        : running
          ? isTimer
            ? 'scheduled'
            : 'running'
          : role.status === 'stopped'
            ? 'stopped'
            : 'unknown';
      const condition: StandsSectionDataWriter['items'][number]['condition'] = running
        ? 'serving'
        : role.status === 'stopped'
          ? 'not-serving'
          : 'unknown';
      const app =
        appByUnit.get(unit) ??
        (isTimer
          ? appByUnit.get(`${unit.slice(0, -'.timer'.length)}.service`)
          : undefined);
      items.push({
        standId: stand.id,
        projectId: stand.projectId,
        projectRoot: stand.projectRoot,
        repositoryId: app?.repositoryId ?? null,
        roleId: role.id,
        unit,
        kind: 'systemd',
        state,
        condition,
        paused,
        pauseReason,
        pinned: stand.pin !== null,
        pinExpiresAt: stand.pin?.until ?? null,
        workingDirectory: app?.workingDirectory ?? null,
        activeEnteredAt: app?.activeEnteredAt ?? null,
        mainPid: role.pid,
        startsAtBoot: bootStarts.get(unit) ?? null,
      });
    }
  }
  items.sort((left, right) => left.unit.localeCompare(right.unit));
  const stands: StandsSectionDataWriter['stands'] = devStands.stands.map((stand) => ({
    standId: stand.id,
    projectId: stand.projectId,
    lifecycle: stand.state,
    since: stand.since,
    permanent: stand.permanent,
    pin: stand.pin,
    reclaimableBytes: stand.reclaimableBytes,
    lastFreedBytes: stand.lastFreedBytes,
  }));
  return {
    status: 'ok',
    data: {
      items,
      policyConfigured: devStands.policyConfigured,
      autoParkEnabled: devStands.autoParkEnabled,
      stands,
    },
  };
}

export async function buildTrafficSwitchSection(
  context: SnapshotContext,
  extra: ExtraProvidersOptions,
): Promise<
  | { status: 'ok'; data: TrafficSwitchSectionDataWriter }
  | { status: 'not-applicable'; reason: 'not-declared' }
> {
  if (!extra.readTrafficSwitch) {
    return { status: 'not-applicable', reason: 'not-declared' };
  }
  const report = await extra.readTrafficSwitch();
  if (!report.declared && !report.installed) {
    return { status: 'not-applicable', reason: 'not-declared' };
  }
  const domains: TrafficSwitchSectionDataWriter['domains'] =
    report.routes.status === 'observed'
      ? report.routes.items.map((route) => ({
          domain: route.route,
          activeBackend: route.target,
          standbyBackend: route.standby,
          healthy:
            route.state === 'running' &&
            route.slot !== 'absent' &&
            route.slot !== 'foreign',
        }))
      : [];
  const status: TrafficSwitchSectionDataWriter['status'] =
    report.findings.length === 0 && report.answer.status === 'answering'
      ? 'ready'
      : report.answer.status === 'answering'
        ? 'degraded'
        : 'unavailable';
  const detail =
    report.findings.length > 0
      ? report.findings.join(', ').slice(0, 512)
      : report.answer.status !== 'answering' && report.answer.status !== 'not-asked'
        ? report.answer.detail.slice(0, 512)
        : null;
  let l7: TrafficSwitchSectionDataWriter['l7'] = null;
  if (report.answer.status === 'answering' && extra.readTrafficSwitchMetrics) {
    // tolerates: L7 metrics unavailability leaves trafficSwitch section readable with `l7: null`.
    const rawMetrics = await extra.readTrafficSwitchMetrics().catch(() => null);
    if (rawMetrics !== null) {
      const switchServiceRoutes = new Map<
        string,
        { readonly hosts: readonly string[]; readonly pathPrefix: string }
      >();
      for (const svc of report.answer.switch.services) {
        switchServiceRoutes.set(svc.name, {
          hosts: svc.hosts,
          pathPrefix: svc.pathPrefix || '/',
        });
      }
      const routeByService = new Map<
        string,
        {
          readonly projectId: string;
          readonly deploymentId: string;
          readonly environment: string;
          readonly routeId: string;
          readonly domains: readonly string[];
          readonly pathPrefix: string;
        }
      >();
      if (report.routes.status === 'observed') {
        for (const item of report.routes.items) {
          if (item.identity !== null && !routeByService.has(item.service)) {
            const spec = switchServiceRoutes.get(item.service);
            routeByService.set(item.service, {
              projectId: item.identity.projectId,
              deploymentId: item.identity.deploymentId,
              environment: item.identity.environment,
              routeId: item.route,
              domains: spec?.hosts ?? [],
              pathPrefix: spec?.pathPrefix ?? '/',
            });
          }
        }
      }
      const hasUnattributedService = rawMetrics.services.some(
        (svc) => !routeByService.has(svc.service),
      );
      const fallbackIndex = hasUnattributedService
        ? await buildNodeRouteAttributionIndex({
            stateRoot: context.stateRoot,
            profile: null,
            switchServiceRoutes,
            now: context.now,
            // tolerates: unreadable catalog/route registry leaves fallback attribution empty without failing trafficSwitch.
          }).catch(() => null)
        : null;
      l7 = projectTrafficSwitchMetricsToL7(
        rawMetrics,
        {
          lookupBySwitchService: (service, host, pathPrefix) =>
            (service ? routeByService.get(service) : undefined) ??
            fallbackIndex?.lookupBySwitchService(service, host, pathPrefix) ??
            null,
        },
        switchServiceRoutes,
      );
    }
  }
  return {
    status: 'ok',
    data: {
      declared: report.declared,
      provider: 'nginx',
      status,
      domains,
      detail,
      l7,
    },
  };
}

function mapScheduledResult(
  raw: string,
): NonNullable<ScheduledSectionDataWriter['items'][number]['lastRun']>['result'] {
  if (raw === 'success') return 'succeeded';
  if (raw === 'timeout') return 'timed-out';
  if (raw === 'signal' || raw === 'core-dump') return 'aborted';
  if (raw === 'exit-code' || raw === 'failed') return 'failed';
  return 'unknown';
}

export function buildScheduledSection(
  snapshot: HostAppsSnapshot,
):
  | { status: 'ok'; data: ScheduledSectionDataWriter }
  | { status: 'not-applicable'; reason: 'no-scheduled-roles' } {
  const scheduledRows = snapshot.rows.filter((row) => row.schedule !== undefined);
  if (scheduledRows.length === 0) {
    return { status: 'not-applicable', reason: 'no-scheduled-roles' };
  }
  const items: ScheduledSectionDataWriter['items'] = [];
  for (const row of scheduledRows) {
    const schedule = row.schedule;
    if (schedule === undefined) continue;
    const timerState: ScheduledSectionDataWriter['items'][number]['timerState'] =
      schedule.armed ? 'armed' : row.state === 'missing' ? 'missing' : 'inactive';
    const condition: ScheduledSectionDataWriter['items'][number]['condition'] =
      schedule.armed || schedule.running
        ? 'serving'
        : row.state === 'missing'
          ? 'absent'
          : 'not-serving';
    const exitNumeric =
      schedule.lastRun !== null && /^\d+$/.test(schedule.lastRun.exitStatus)
        ? Number(schedule.lastRun.exitStatus)
        : null;
    items.push({
      deployment: {
        schemaVersion: 1,
        projectId: row.identity.projectId,
        deploymentId: row.identity.deploymentId,
        environment: row.identity.environment,
      },
      role: row.identity.targetId,
      unit: row.unit ?? row.process,
      timer: schedule.timer,
      schedule: null,
      timerState,
      condition,
      nextRunAt: schedule.nextRunAt,
      lastRun: schedule.lastRun
        ? {
            startedAt: schedule.lastRun.startedAt,
            finishedAt: schedule.lastRun.finishedAt,
            exitCode:
              exitNumeric !== null && Number.isSafeInteger(exitNumeric)
                ? exitNumeric
                : null,
            result: mapScheduledResult(schedule.lastRun.result),
            durationMs: schedule.lastRun.durationMs,
          }
        : null,
    });
  }
  items.sort((left, right) => left.unit.localeCompare(right.unit));
  return { status: 'ok', data: { items } };
}

export async function buildUnitsSection(
  context: SnapshotContext,
  extra: ExtraProvidersOptions,
  snapshot: HostAppsSnapshot | null,
  activeRunScopes: ReadonlyMap<string, string>,
): Promise<
  | { status: 'ok'; data: UnitsSectionDataWriter }
  | { status: 'not-applicable'; reason: 'unsupported-platform' }
> {
  if (process.platform !== 'linux' && !extra.listSystemdUnits) {
    return { status: 'not-applicable', reason: 'unsupported-platform' };
  }
  const listUnits =
    extra.listSystemdUnits ?? (() => listSystemdUnitsDefault(context.capture));
  const [rawUnits, thirdPartyResult, unitResult] = await Promise.all([
    listUnits(),
    // tolerates: unreadable auxiliary unit declarations still allow attributing DevKit-managed units.
    readNodeThirdPartyDeclarations(context.stateRoot).catch(() => ({
      declarations: [],
      refused: [],
    })),
    readNodeUnitDeclarations(context.stateRoot).catch(() => ({
      declarations: [],
      refused: [],
    })),
  ]);
  const thirdPartyDeclarations = thirdPartyResult.declarations;
  const unitDeclarations = unitResult.declarations;

  const releaseUnits = new Map<string, string>();
  const devStandUnits = new Map<string, string>();
  if (snapshot) {
    for (const row of snapshot.rows) {
      if (!row.unit) continue;
      if (row.management !== 'release') {
        devStandUnits.set(row.unit, row.selector);
        if (row.schedule?.timer) devStandUnits.set(row.schedule.timer, row.selector);
      } else {
        releaseUnits.set(row.unit, row.selector);
        if (row.schedule?.timer) releaseUnits.set(row.schedule.timer, row.selector);
      }
    }
  }

  return {
    status: 'ok',
    data: {
      items: attributeHostUnits({
        rawUnits,
        releaseUnits,
        devStandUnits,
        runScopeUnits: activeRunScopes,
        thirdPartyDeclarations,
        unitDeclarations,
      }),
    },
  };
}
