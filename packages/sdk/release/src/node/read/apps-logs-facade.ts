import { z } from 'zod';
import { UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  isUnknownEnumValue,
  type OpenEnumValue,
} from '../../contract/node-contract-shape.ts';
import { parseLogSinceInstant } from '../../host-apps/log-query.ts';
import {
  type HostAppManagement,
  HostAppManagementSchema,
} from '../../host-apps/management-contract.ts';
import type {
  NodeTargetLogFrom,
  NodeTargetLogPage,
  NodeTargetLogReadInput,
  NodeTargetLogSelector,
} from '../logs/contract.ts';
import type { NodeTargetLogCursor } from '../logs/target-log-cursor.ts';
import type { AppsSectionData } from '../snapshot/section-contracts.ts';
import {
  type NodeContractReadOutcome,
  readNodeSnapshot,
  readTargetLog,
} from './node-contract-client.ts';
import type { NodeReadOnlyClient } from './read-only-client.ts';

/** Transport used to fulfil a high-level node read call. */
export type NodeAppsTransport = 'local-socket' | 'local-launchd' | 'wire' | 'client';

/** Typed failure reasons returned when node apps cannot be read. */
export type NodeAppsReadFailureReason =
  | 'socket-unavailable'
  | 'wire-unavailable'
  | 'section-unavailable'
  | 'refused'
  | 'timeout'
  | 'cancelled'
  | 'observer-failed';

/** Typed failure reasons returned when target logs cannot be read. */
export type NodeTargetLogsReadFailureReason =
  | 'socket-unavailable'
  | 'wire-unavailable'
  | 'invalid-query'
  | 'refused'
  | 'timeout'
  | 'cancelled'
  | 'observer-failed';

/** Filter fields applied to `readNodeApps` / `readLocalNodeApps` results. */
export interface NodeAppsFilter {
  readonly project?: string;
  readonly deployment?: string;
  readonly environment?: string;
  readonly unit?: string;
  readonly role?: string;
  readonly source?: 'release' | 'dev-stand' | 'ad-hoc';
  readonly management?: HostAppManagement;
}

/** Normalized application row returned across Linux Unix socket, macOS launchd, and StitchWire. */
export const NodeAppSummarySchema = z.strictObject({
  selector: z.string().min(1),
  projectId: z.string().min(1),
  deploymentId: z.string().min(1),
  environment: z.string().min(1),
  role: z.string().min(1),
  alias: z.string().min(1).nullable(),
  unit: z.string().min(1),
  source: z.string().min(1),
  management: HostAppManagementSchema,
  state: z.string().min(1),
  condition: z.string().min(1),
  incident: z.string().min(1).nullable(),
  pid: z.number().int().nonnegative().nullable(),
  restarts: z.number().int().nonnegative().nullable(),
  uptimeMs: z.number().int().nonnegative().nullable(),
  activeEnteredAt: UtcInstantSchema.nullable(),
  memoryCurrentBytes: z.number().int().nonnegative().nullable(),
  memoryPeakBytes: z.number().int().nonnegative().nullable(),
  memoryLimitBytes: z.number().int().nonnegative().nullable(),
  cpuUsageNSec: z.string().min(1).nullable(),
  tasksCurrent: z.number().int().nonnegative().nullable(),
  productRelease: z.string().min(1).nullable(),
  releaseSha: z.string().min(1).nullable(),
  repositoryId: z.string().min(1).nullable(),
  ports: z.array(
    z.strictObject({
      role: z.string().min(1),
      port: z.number().int().min(1).max(65_535),
      standbyPort: z.number().int().min(1).max(65_535).nullable().optional(),
      protocol: z.string().min(1).optional(),
    }),
  ),
  routes: z.array(
    z.strictObject({
      domain: z.string().min(1),
      target: z.string().min(1),
      status: z.string().min(1),
      routeId: z.string().min(1).nullable().optional(),
      pathPrefix: z.string().min(1).nullable().optional(),
      upstream: z.string().min(1).nullable().optional(),
      switchStatus: z.string().min(1).nullable().optional(),
      switchService: z.string().min(1).nullable().optional(),
      switchActiveTarget: z.string().min(1).nullable().optional(),
      switchHosts: z.array(z.string().min(1)).optional(),
      switchDetail: z.string().nullable().optional(),
    }),
  ),
  healthProbe: z
    .strictObject({
      kind: z.string().min(1),
      path: z.string().min(1).nullable(),
      url: z.string().min(1).nullable(),
    })
    .nullable()
    .optional(),
});
export type NodeAppSummary = z.infer<typeof NodeAppSummarySchema>;

/** Discriminated result of reading node applications; failures are explicit, never silent `[]`. */
export type NodeAppsReadResult =
  | {
      readonly status: 'ok';
      readonly transport: NodeAppsTransport;
      readonly nodeId: string | null;
      readonly capturedAt: string;
      readonly apps: NodeAppSummary[];
    }
  | {
      readonly status: 'unavailable';
      readonly transport: NodeAppsTransport;
      readonly reason: NodeAppsReadFailureReason;
      readonly detail: string;
    };

/** One structured, syslog-header-free log entry returned by `readNodeTargetLogs`. */
export const NodeTargetLogRecordSchema = z.strictObject({
  ts: UtcInstantSchema.nullable(),
  line: z.string(),
  unit: z.string().min(1).nullable(),
  target: z.string().min(1),
  cursor: z.string().min(1).nullable().optional(),
  stream: z.string().min(1).optional(),
  pid: z.number().int().nonnegative().nullable().optional(),
  truncated: z.boolean().optional(),
});
export type NodeTargetLogRecord = z.infer<typeof NodeTargetLogRecordSchema>;

/** Discriminated result of reading logs for one target; failures are explicit and typed. */
export type NodeTargetLogsReadResult =
  | {
      readonly status: 'ok';
      readonly transport: NodeAppsTransport;
      readonly target: string;
      readonly unit: string | null;
      readonly namespace: string | null;
      readonly lines: string[];
      readonly entries: NodeTargetLogRecord[];
      readonly olderCursor: string | null;
      readonly newerCursor: string | null;
      readonly returnedBytes: number;
      readonly omittedBytes: number;
    }
  | {
      readonly status: 'not-found';
      readonly transport: NodeAppsTransport;
      readonly target: string;
      readonly detail: string;
    }
  | {
      readonly status: 'ambiguous';
      readonly transport: NodeAppsTransport;
      readonly target: string;
      readonly detail: string;
    }
  | {
      readonly status: 'gap';
      readonly transport: NodeAppsTransport;
      readonly target: string;
      readonly unit: string | null;
      readonly reason: string;
      readonly detail: string;
    }
  | {
      readonly status: 'unavailable';
      readonly transport: NodeAppsTransport;
      readonly reason: NodeTargetLogsReadFailureReason;
      readonly detail: string;
    };

/** Input options for reading logs through an existing `NodeReadOnlyClient`. */
export interface NodeTargetLogsClientInput {
  readonly target: string | NodeTargetLogSelector;
  readonly lines?: number;
  /**
   * Lower time bound as an ISO-8601 instant with timezone or compact duration (`15m`, `1h`).
   * May be combined with `cursor`: both Linux `journalctl` and macOS `launchd` apply `since`
   * as a post-filter over the anchored page and stop `older` pagination once entries fall before it.
   */
  readonly since?: string;
  readonly match?: string;
  readonly cursor?: NodeTargetLogCursor;
  readonly direction?: 'older' | 'newer';
  readonly from?: NodeTargetLogFrom;
  readonly maxBytes?: number;
  readonly waitMs?: number;
  readonly transport?: NodeAppsTransport;
  readonly signal?: AbortSignal;
}

/** Normalize a string or structured target selector into wire form plus display label. */
export function normalizeTargetLogSelector(
  raw: string | NodeTargetLogSelector,
): { readonly selector: NodeTargetLogSelector; readonly displayTarget: string } | null {
  if (typeof raw !== 'string') {
    const displayTarget =
      'unit' in raw
        ? raw.unit
        : 'selector' in raw
          ? raw.selector
          : `${raw.deployment.projectId}/${raw.deployment.deploymentId}/${raw.deployment.environment}/${raw.role}`;
    return { selector: raw, displayTarget };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 384) return null;
  const segments = trimmed.split('/');
  if (segments.length === 4 && segments.every((part) => part.length > 0)) {
    const [projectId, deploymentId, environment, role] = segments;
    if (
      projectId !== undefined &&
      deploymentId !== undefined &&
      environment !== undefined &&
      role !== undefined
    ) {
      return {
        selector: {
          deployment: { projectId, deploymentId, environment },
          role,
        },
        displayTarget: trimmed,
      };
    }
  }
  return { selector: { selector: trimmed }, displayTarget: trimmed };
}

/** Filter normalized node application rows by project, deployment, environment, unit, role, or source. */
export function filterNodeAppSummaries(
  apps: readonly NodeAppSummary[],
  filter: NodeAppsFilter = {},
): NodeAppSummary[] {
  return apps.filter((item) => {
    if (filter.project !== undefined && item.projectId !== filter.project) return false;
    if (
      filter.deployment !== undefined &&
      item.deploymentId !== filter.deployment &&
      item.alias !== filter.deployment
    ) {
      return false;
    }
    if (filter.environment !== undefined && item.environment !== filter.environment) {
      return false;
    }
    if (filter.unit !== undefined && item.unit !== filter.unit) return false;
    if (filter.role !== undefined && item.role !== filter.role) return false;
    if (filter.source !== undefined && item.source !== filter.source) return false;
    if (filter.management !== undefined && item.management !== filter.management) {
      return false;
    }
    return true;
  });
}

function deriveUptimeMs(
  state: string,
  activeEnteredAt: string | null,
  capturedAt: string,
): number | null {
  if (state !== 'running' && state !== 'degraded') return null;
  if (activeEnteredAt === null) return null;
  const enteredMs = Date.parse(activeEnteredAt);
  const capturedMs = Date.parse(capturedAt);
  if (!Number.isFinite(enteredMs) || !Number.isFinite(capturedMs)) return null;
  return Math.max(0, Math.round(capturedMs - enteredMs));
}

function openEnumText(value: OpenEnumValue<string>): string {
  return isUnknownEnumValue(value) ? value.raw : value;
}

function inferManagementFromSource(source: string): HostAppManagement {
  if (source === 'ad-hoc' || source === 'quick-run') return 'ad-hoc';
  if (source === 'dev-stand') return 'declared';
  return 'release';
}

function projectSnapshotAppItem(
  item: AppsSectionData['items'][number],
  capturedAt: string,
): NodeAppSummary {
  const state = openEnumText(item.state);
  const incident = openEnumText(item.incident);
  const rawSource = openEnumText(item.source);
  const source = rawSource === 'quick-run' ? 'ad-hoc' : rawSource;
  const rawManagement =
    item.management !== undefined ? openEnumText(item.management) : undefined;
  const parsedManagement = HostAppManagementSchema.safeParse(rawManagement);
  const management = parsedManagement.success
    ? parsedManagement.data
    : inferManagementFromSource(source);
  return {
    selector: item.selector,
    projectId: item.deployment.projectId,
    deploymentId: item.deployment.deploymentId,
    environment: item.deployment.environment,
    role: item.role,
    alias: item.alias,
    unit: item.unit,
    source,
    management,
    state,
    condition: item.condition,
    incident: incident === 'none' ? null : incident,
    pid: item.mainPid,
    restarts: item.restarts,
    uptimeMs: deriveUptimeMs(state, item.activeEnteredAt, capturedAt),
    activeEnteredAt: item.activeEnteredAt,
    memoryCurrentBytes: item.metrics.memoryCurrentBytes,
    memoryPeakBytes: item.metrics.memoryPeakBytes,
    memoryLimitBytes: item.metrics.memoryLimitBytes,
    cpuUsageNSec: item.metrics.cpuUsageNSec,
    tasksCurrent: item.metrics.tasksCurrent,
    productRelease: item.productRelease,
    releaseSha: item.releaseSha,
    repositoryId: item.repositoryId,
    ports: item.ports.map((port) => ({
      role: port.role,
      port: port.port,
      ...(port.standbyPort !== undefined ? { standbyPort: port.standbyPort } : {}),
      ...(port.protocol !== undefined ? { protocol: port.protocol } : {}),
    })),
    routes: item.routes.map((route) => ({
      domain: route.domain,
      target: route.target,
      status: openEnumText(route.status),
      ...(route.routeId !== undefined ? { routeId: route.routeId } : {}),
      ...(route.pathPrefix !== undefined ? { pathPrefix: route.pathPrefix } : {}),
      ...(route.upstream !== undefined ? { upstream: route.upstream } : {}),
      ...(route.switchStatus !== undefined
        ? {
            switchStatus:
              route.switchStatus === null ? null : openEnumText(route.switchStatus),
          }
        : {}),
      ...(route.switchService !== undefined
        ? { switchService: route.switchService }
        : {}),
      ...(route.switchActiveTarget !== undefined
        ? { switchActiveTarget: route.switchActiveTarget }
        : {}),
      ...(route.switchHosts !== undefined ? { switchHosts: [...route.switchHosts] } : {}),
      ...(route.switchDetail !== undefined ? { switchDetail: route.switchDetail } : {}),
    })),
    ...(item.probe.kind !== undefined && item.probe.kind !== null
      ? {
          healthProbe: {
            kind: openEnumText(item.probe.kind),
            path: item.probe.path ?? null,
            url: item.probe.url ?? null,
          },
        }
      : {}),
  };
}

function mapContractFailureReason(
  outcome: Exclude<NodeContractReadOutcome<unknown>, { status: 'ok' }>,
  transport: NodeAppsTransport,
): { readonly reason: NodeAppsReadFailureReason; readonly detail: string } {
  if (outcome.status === 'refused') {
    return { reason: 'refused', detail: outcome.reason };
  }
  if (outcome.status === 'unavailable') {
    return {
      reason: transport === 'wire' ? 'wire-unavailable' : 'socket-unavailable',
      detail: outcome.reason,
    };
  }
  const code = outcome.failure?.code;
  const issue = outcome.failure?.issue;
  if (code === 'cancelled')
    return { reason: 'cancelled', detail: issue ?? outcome.detail };
  if (code === 'timeout') return { reason: 'timeout', detail: issue ?? outcome.detail };
  if (
    outcome.detail === 'wire-service-denied' ||
    outcome.detail === 'wire-service-unsupported' ||
    outcome.detail === 'wire-service-invalid-request'
  ) {
    return { reason: 'refused', detail: issue ?? outcome.detail };
  }
  return {
    reason: transport === 'wire' ? 'wire-unavailable' : 'socket-unavailable',
    detail: issue ?? (code ? `${outcome.detail} (${code})` : outcome.detail),
  };
}

/** Read and filter node applications through any `NodeReadOnlyClient` (socket, Wire, or fake). */
export async function readNodeAppsFromClient(
  client: NodeReadOnlyClient,
  options: NodeAppsFilter & {
    readonly transport?: NodeAppsTransport;
    readonly signal?: AbortSignal;
  } = {},
): Promise<NodeAppsReadResult> {
  const transport = options.transport ?? 'client';
  const outcome = await readNodeSnapshot(
    client,
    { sections: ['node', 'apps'] },
    options.signal !== undefined ? { signal: options.signal } : {},
  );
  if (outcome.status !== 'ok') {
    const mapped = mapContractFailureReason(outcome, transport);
    return { status: 'unavailable', transport, ...mapped };
  }
  const snapshot = outcome.data;
  const appsSection = snapshot.sections.apps;
  if (appsSection?.status !== 'ok') {
    const reasonDetail =
      appsSection === undefined
        ? 'apps section omitted from snapshot'
        : appsSection.status === 'unavailable'
          ? `${openEnumText(appsSection.reason)}: ${appsSection.detail || 'unavailable'}`
          : appsSection.status;
    return {
      status: 'unavailable',
      transport,
      reason: 'section-unavailable',
      detail: reasonDetail,
    };
  }
  const nodeSection = snapshot.sections.node;
  const nodeId = nodeSection?.status === 'ok' ? nodeSection.data.nodeId : null;
  const projected = appsSection.data.items.map((item) =>
    projectSnapshotAppItem(item, snapshot.observedAt),
  );
  return {
    status: 'ok',
    transport,
    nodeId,
    capturedAt: snapshot.observedAt,
    apps: filterNodeAppSummaries(projected, options),
  };
}

/** Project one `node-target-log-page/v1` payload into a normalized `NodeTargetLogsReadResult`. */
export function projectTargetLogPage(input: {
  readonly page: NodeTargetLogPage;
  readonly displayTarget: string;
  readonly transport: NodeAppsTransport;
}): NodeTargetLogsReadResult {
  const { page, displayTarget, transport } = input;
  if (page.status === 'not-found') {
    return {
      status: 'not-found',
      transport,
      target: displayTarget,
      detail: `target "${displayTarget}" was not found among declared node applications`,
    };
  }
  if (page.status === 'gap') {
    return {
      status: 'gap',
      transport,
      target: displayTarget,
      unit: page.unit,
      reason: page.gap ? openEnumText(page.gap.reason) : 'cursor-lost',
      detail: page.gap?.detail ?? 'log cursor is no longer valid',
    };
  }
  const entries: NodeTargetLogRecord[] = page.lines.map((entry) => ({
    ts: entry.at,
    line: entry.message,
    unit: page.unit,
    target: displayTarget,
    cursor: entry.cursor,
    stream: openEnumText(entry.stream),
    pid: entry.pid,
    truncated: entry.truncated,
  }));
  return {
    status: 'ok',
    transport,
    target: displayTarget,
    unit: page.unit,
    namespace: page.namespace,
    lines: entries.map((entry) => entry.line),
    entries,
    olderCursor: page.olderCursor,
    newerCursor: page.newerCursor,
    returnedBytes: page.returnedBytes,
    omittedBytes: page.omittedBytes,
  };
}

/** Read target logs through any `NodeReadOnlyClient` (socket, Wire, or fake) without spawning CLI. */
export async function readNodeTargetLogsFromClient(
  client: NodeReadOnlyClient,
  input: NodeTargetLogsClientInput,
): Promise<NodeTargetLogsReadResult> {
  const transport = input.transport ?? 'client';
  const normalized = normalizeTargetLogSelector(input.target);
  if (normalized === null) {
    return {
      status: 'unavailable',
      transport,
      reason: 'invalid-query',
      detail: 'target must be a non-empty selector (at most 384 characters)',
    };
  }
  if (input.since !== undefined && parseLogSinceInstant(input.since) === null) {
    return {
      status: 'unavailable',
      transport,
      reason: 'invalid-query',
      detail: `invalid since window "${input.since}": expected ISO-8601 instant with timezone or compact duration (e.g. 15m, 1h)`,
    };
  }
  if (input.cursor !== undefined && input.from !== undefined) {
    return {
      status: 'unavailable',
      transport,
      reason: 'invalid-query',
      detail: 'cursor and from cannot be combined',
    };
  }

  const requestInput: NodeTargetLogReadInput = {
    target: normalized.selector,
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.match !== undefined && input.match.length > 0
      ? { match: input.match }
      : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    ...(input.lines !== undefined
      ? { limit: Math.min(Math.max(1, Math.trunc(input.lines)), 1_000) }
      : { limit: 100 }),
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
    ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
  };

  const outcome = await readTargetLog(
    client,
    requestInput,
    input.signal !== undefined ? { signal: input.signal } : {},
  );
  if (outcome.status !== 'ok') {
    const mapped = mapContractFailureReason(outcome, transport);
    const reason: NodeTargetLogsReadFailureReason =
      mapped.reason === 'section-unavailable' ? 'observer-failed' : mapped.reason;
    return { status: 'unavailable', transport, reason, detail: mapped.detail };
  }
  return projectTargetLogPage({
    page: outcome.data,
    displayTarget: normalized.displayTarget,
    transport,
  });
}
