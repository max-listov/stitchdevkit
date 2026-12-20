import { parseLogSinceInstant } from '../../host-apps/log-query.ts';
import { type HostAppsProfile, readHostAppsProfile } from '../../host-apps/profile.ts';
import type {
  TrafficSwitchMetricsResponse,
  TrafficSwitchRequestsResponse,
} from '../../traffic-switch/contract.ts';
import type { TrafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import {
  MAX_ROUTE_LOGS_LIMIT,
  NODE_ROUTE_LOGS_PAGE_SCHEMA_ID,
  type NodeRouteL7MetricsWriter,
  type NodeRouteLogEventWriter,
  type NodeRouteLogsPageWriter,
  NodeRouteLogsPageWriterSchema,
  type NodeRouteLogsReadParsedInput,
} from './contract.ts';
import {
  decodeRouteLogsCursor,
  encodeRouteLogsCursor,
  type ParsedRouteLogsCursor,
} from './cursor.ts';
import {
  computeEventsL7Metrics,
  filterProjectedSwitchMetrics,
  mergeL7Metrics,
  projectTrafficSwitchMetricsToL7,
} from './metrics.ts';
import {
  buildNodeRouteAttributionIndex,
  type NodeRouteAttributionIndex,
} from './route-index.ts';
import {
  applyBoundsAndRewind,
  type CollectedRouteEvent,
  collectNginxRouteEvents,
  hasIdentityOrHostFilters,
  hasPerRequestFilters,
  mapSwitchEvents,
  type NginxReadMeta,
  type RouteLogsGap,
  readEffectiveNginxText,
  resolveSwitchClient,
  routeLogsErrorMessage,
  type SwitchClientLike,
} from './route-logs-collect.ts';
import { sanitizeRouteHost, sanitizeRouteMethod } from './sanitize.ts';

/** Runtime seams for `readNodeRouteLogs` (injectable for hermetic unit tests). */
export interface ReadNodeRouteLogsOptions {
  readonly stateRoot: string;
  readonly profileFile?: string;
  readonly profile?: HostAppsProfile | null;
  readonly switchLayout?: TrafficSwitchNodeLayout;
  readonly switchClient?: SwitchClientLike | null;
  readonly readEffectiveNginx?: () => Promise<string | null>;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
}

async function computeRouteLogsMetrics(input: {
  readonly request: NodeRouteLogsReadParsedInput;
  readonly now: Date;
  readonly sinceMs: number | null;
  readonly activeSources: readonly ('switch' | 'nginx')[];
  readonly parsedCursor: ParsedRouteLogsCursor | null;
  readonly index: NodeRouteAttributionIndex;
  readonly switchClient: SwitchClientLike | null;
  readonly targetSwitchService: string | undefined;
  readonly switchServiceRoutes: ReadonlyMap<
    string,
    { readonly hosts: readonly string[]; readonly pathPrefix: string }
  >;
  readonly switchMetricsRaw: TrafficSwitchMetricsResponse | null;
  readonly switchCollectedEvents: readonly NodeRouteLogEventWriter[];
  readonly nginxCollectedEvents: readonly NodeRouteLogEventWriter[];
  readonly nginxHasMore: boolean;
  readonly suppressSwitchServed: boolean;
  readonly switchServedRoutes: ReadonlyArray<{
    readonly hosts: readonly string[];
    readonly pathPrefix: string;
  }>;
}): Promise<NodeRouteL7MetricsWriter | null> {
  const { request, now, sinceMs, activeSources, parsedCursor, index } = input;
  const perReqFiltered = hasPerRequestFilters(request);
  const idOrHostFiltered = hasIdentityOrHostFilters(request);

  let switchMetrics: NodeRouteL7MetricsWriter | null = null;
  if (activeSources.includes('switch')) {
    if (input.switchMetricsRaw !== null && !perReqFiltered) {
      const projected = projectTrafficSwitchMetricsToL7(
        input.switchMetricsRaw,
        index,
        input.switchServiceRoutes,
      );
      switchMetrics = idOrHostFiltered
        ? filterProjectedSwitchMetrics(projected, request)
        : projected;
    } else {
      let windowEvents = input.switchCollectedEvents;
      if (parsedCursor !== null && input.switchClient !== null) {
        const windowStartMs = now.getTime() - request.windowMinutes * 60_000;
        const effectiveSince = new Date(
          sinceMs !== null ? Math.max(sinceMs, windowStartMs) : windowStartMs,
        );
        // tolerates: fallback to collected events if trailing window query fails.
        const rawWindow = await input.switchClient
          .requests({
            ...(input.targetSwitchService ? { service: input.targetSwitchService } : {}),
            ...(request.host ? { host: sanitizeRouteHost(request.host) } : {}),
            ...(request.method ? { method: sanitizeRouteMethod(request.method) } : {}),
            ...(request.statusClass ? { statusClass: request.statusClass } : {}),
            ...(request.pathPrefix ? { pathPrefix: request.pathPrefix } : {}),
            since: effectiveSince.toISOString(),
            limit: MAX_ROUTE_LOGS_LIMIT,
          })
          .catch(() => null);
        if (rawWindow !== null) {
          windowEvents = mapSwitchEvents(rawWindow.events, index, request, sinceMs).map(
            (item) => item.event,
          );
        }
      }
      switchMetrics = computeEventsL7Metrics({
        events: windowEvents,
        now,
        windowMinutes: request.windowMinutes,
        source: 'switch',
      });
    }
  }

  let nginxMetrics: NodeRouteL7MetricsWriter | null = null;
  if (activeSources.includes('nginx')) {
    let nginxWindowEvents = input.nginxCollectedEvents;
    if (parsedCursor !== null || input.nginxHasMore) {
      const trailing = await collectNginxRouteEvents({
        index,
        parsedCursor: null,
        request,
        sinceMs,
        suppressSwitchServed: input.suppressSwitchServed,
        switchServedRoutes: input.switchServedRoutes,
      });
      nginxWindowEvents = trailing.events.map((item) => item.event);
    }
    nginxMetrics = computeEventsL7Metrics({
      events: nginxWindowEvents,
      now,
      windowMinutes: request.windowMinutes,
      source: 'nginx',
    });
  }

  if (switchMetrics !== null && nginxMetrics !== null) {
    return mergeL7Metrics({ switchMetrics, nginxMetrics, now });
  }
  return switchMetrics ?? nginxMetrics ?? null;
}

/**
 * Read bounded, secret-free L7 HTTP request logs and optional sliding L7 metrics from
 * `devkit-switch` and/or project-scoped nginx access logs on this node.
 */
export async function readNodeRouteLogs(
  input: NodeRouteLogsReadParsedInput,
  options: ReadNodeRouteLogsOptions,
): Promise<NodeRouteLogsPageWriter> {
  options.signal?.throwIfAborted();
  const now = (options.now ?? (() => new Date()))();
  const sinceInstant = input.since ? parseLogSinceInstant(input.since, now) : null;
  const sinceMs = sinceInstant !== null ? sinceInstant.getTime() : null;

  let parsedCursor: ParsedRouteLogsCursor | null = null;
  if (input.cursor !== undefined) {
    parsedCursor = decodeRouteLogsCursor(input.cursor);
    if (parsedCursor === null) {
      return NodeRouteLogsPageWriterSchema.parse({
        schema: NODE_ROUTE_LOGS_PAGE_SCHEMA_ID,
        status: 'gap',
        sources: [],
        events: [],
        nextCursor: null,
        returnedBytes: 0,
        truncated: false,
        gap: { reason: 'cursor-invalid', detail: 'cursor could not be decoded' },
      });
    }
  }

  const profile =
    options.profile !== undefined
      ? options.profile
      : options.profileFile
        ? // tolerates: missing profile falls back to null so the reader reports not-configured cleanly.
          await readHostAppsProfile({ profileFile: options.profileFile }).catch(
            () => null,
          )
        : null;

  const wantSwitch = input.source === 'all' || input.source === 'switch';
  const wantNginx = input.source === 'all' || input.source === 'nginx';

  const switchResolved = await resolveSwitchClient(wantSwitch, options);
  const [switchStatus, effectiveNginxText] = await Promise.all([
    switchResolved.client
      ? // tolerates: status enriches service->host mapping; request read still succeeds or reports unavailable.
        switchResolved.client.status().catch(() => null)
      : Promise.resolve(null),
    readEffectiveNginxText(wantNginx, profile, options.readEffectiveNginx),
  ]);

  const switchServiceRoutes = new Map<
    string,
    { readonly hosts: readonly string[]; readonly pathPrefix: string }
  >();
  const switchServedRoutes: Array<{
    readonly hosts: readonly string[];
    readonly pathPrefix: string;
  }> = [];
  if (switchStatus !== null) {
    for (const svc of switchStatus.services) {
      const hosts = svc.hosts.map(sanitizeRouteHost).filter(Boolean);
      const pathPrefix = svc.pathPrefix || '/';
      switchServiceRoutes.set(svc.name, { hosts, pathPrefix });
      switchServedRoutes.push({ hosts, pathPrefix });
    }
  }

  const index = await buildNodeRouteAttributionIndex({
    stateRoot: options.stateRoot,
    profile,
    effectiveNginxText,
    switchServiceRoutes,
    ...(options.now ? { now: options.now } : {}),
  });

  const nginxConfigured = wantNginx && index.nginxSources.length > 0;
  if ((!wantSwitch || !switchResolved.configured) && (!wantNginx || !nginxConfigured)) {
    return NodeRouteLogsPageWriterSchema.parse({
      schema: NODE_ROUTE_LOGS_PAGE_SCHEMA_ID,
      status: 'not-configured',
      sources: [],
      events: [],
      nextCursor: null,
      returnedBytes: 0,
      truncated: false,
      detail:
        'no traffic switch or project nginx access logs are configured on this node',
    });
  }

  const hasIdentityFilter =
    input.project !== undefined ||
    input.deployment !== undefined ||
    input.routeId !== undefined;
  let targetSwitchService: string | undefined;
  if (hasIdentityFilter && switchServiceRoutes.size > 0) {
    const matchedServices: string[] = [];
    for (const [serviceName, spec] of switchServiceRoutes.entries()) {
      const attr = index.lookupBySwitchService(
        serviceName,
        spec.hosts[0] ?? '',
        spec.pathPrefix,
      );
      if (
        attr !== null &&
        (input.project === undefined || attr.projectId === input.project) &&
        (input.deployment === undefined || attr.deploymentId === input.deployment) &&
        (input.routeId === undefined || attr.routeId === input.routeId)
      ) {
        matchedServices.push(serviceName);
      }
    }
    if (matchedServices.length === 1) targetSwitchService = matchedServices[0];
  }

  let switchRequests: TrafficSwitchRequestsResponse | null = null;
  let switchMetricsRaw: TrafficSwitchMetricsResponse | null = null;
  let switchError: string | null = switchResolved.presenceError;
  if (wantSwitch && switchResolved.client !== null) {
    try {
      const switchLimit =
        hasIdentityFilter && targetSwitchService === undefined
          ? MAX_ROUTE_LOGS_LIMIT
          : input.limit;
      [switchRequests, switchMetricsRaw] = await Promise.all([
        switchResolved.client.requests({
          ...(parsedCursor?.switchPos
            ? {
                epoch: parsedCursor.switchPos.epoch,
                afterSeq: parsedCursor.switchPos.seq,
              }
            : {}),
          ...(targetSwitchService ? { service: targetSwitchService } : {}),
          ...(input.host ? { host: sanitizeRouteHost(input.host) } : {}),
          ...(input.method ? { method: sanitizeRouteMethod(input.method) } : {}),
          ...(input.statusClass ? { statusClass: input.statusClass } : {}),
          ...(input.pathPrefix ? { pathPrefix: input.pathPrefix } : {}),
          ...(sinceInstant ? { since: sinceInstant.toISOString() } : {}),
          limit: switchLimit,
        }),
        input.includeMetrics
          ? switchResolved.client.metrics({ windowMinutes: input.windowMinutes })
          : Promise.resolve(null),
      ]);
    } catch (error) {
      switchError = routeLogsErrorMessage(error);
    }
  }

  const activeSources: Array<'switch' | 'nginx'> = [];
  const collected: CollectedRouteEvent[] = [];
  const switchCollectedEvents: NodeRouteLogEventWriter[] = [];
  let gap: RouteLogsGap | null = null;
  let initialTruncated = false;
  let initialSwitchPos: { epoch: string; seq: number } | undefined;

  if (switchRequests !== null) {
    activeSources.push('switch');
    if (switchRequests.gap) {
      const restarted =
        parsedCursor?.switchPos !== undefined &&
        parsedCursor.switchPos.epoch !== switchRequests.epoch;
      gap = {
        reason: restarted ? 'switch-restarted' : 'ring-evicted',
        detail: restarted
          ? 'traffic switch epoch changed after restart or handover'
          : 'cursor fell behind the traffic switch ring buffer',
      };
    }
    if (switchRequests.truncated) initialTruncated = true;
    initialSwitchPos = {
      epoch: switchRequests.epoch,
      seq: switchRequests.events.at(-1)?.seq ?? switchRequests.latestSeq,
    };
    const mappedSwitch = mapSwitchEvents(switchRequests.events, index, input, sinceMs);
    for (const item of mappedSwitch) {
      collected.push(item);
      switchCollectedEvents.push(item.event);
    }
  }

  let nginxError: string | null = null;
  let nginxHasMore = false;
  let initialNginxPos: Record<string, { inode: string; offset: number }> = {};
  let nginxReadMeta: ReadonlyMap<string, NginxReadMeta> = new Map();
  const nginxCollectedEvents: NodeRouteLogEventWriter[] = [];
  const suppressSwitchServed =
    input.source === 'all' && switchRequests !== null && switchServedRoutes.length > 0;

  if (wantNginx && index.nginxSources.length > 0) {
    const nginxResult = await collectNginxRouteEvents({
      index,
      parsedCursor,
      request: input,
      sinceMs,
      suppressSwitchServed,
      switchServedRoutes,
    });
    nginxError = nginxResult.error;
    nginxHasMore = nginxResult.hasMore;
    initialNginxPos = nginxResult.nextNginxPos;
    nginxReadMeta = nginxResult.readMeta;
    if (nginxResult.hasMore) initialTruncated = true;
    if (gap === null && nginxResult.gap !== null) gap = nginxResult.gap;
    if (nginxResult.readableCount > 0) activeSources.push('nginx');
    for (const item of nginxResult.events) {
      collected.push(item);
      nginxCollectedEvents.push(item.event);
    }
  }

  if (activeSources.length === 0 && (switchError !== null || nginxError !== null)) {
    return NodeRouteLogsPageWriterSchema.parse({
      schema: NODE_ROUTE_LOGS_PAGE_SCHEMA_ID,
      status: 'unavailable',
      sources: [],
      events: [],
      nextCursor: null,
      returnedBytes: 0,
      truncated: false,
      detail: switchError ?? nginxError ?? 'route log sources unavailable',
    });
  }

  const bounded = applyBoundsAndRewind({
    collected,
    request: input,
    parsedCursor,
    initialTruncated,
    initialSwitchPos,
    initialNginxPos,
    nginxReadMeta,
  });

  const nextCursor = encodeRouteLogsCursor({
    ...(bounded.nextSwitchPos ? { switchPos: bounded.nextSwitchPos } : {}),
    ...(Object.keys(bounded.nextNginxPos).length > 0
      ? { nginxPos: bounded.nextNginxPos }
      : {}),
  });

  const metrics = input.includeMetrics
    ? await computeRouteLogsMetrics({
        request: input,
        now,
        sinceMs,
        activeSources,
        parsedCursor,
        index,
        switchClient: switchResolved.client,
        targetSwitchService,
        switchServiceRoutes,
        switchMetricsRaw,
        switchCollectedEvents,
        nginxCollectedEvents,
        nginxHasMore,
        suppressSwitchServed,
        switchServedRoutes,
      })
    : undefined;

  const partialDetailParts: string[] = [];
  if (switchError !== null) {
    partialDetailParts.push(`switch source unavailable: ${switchError}`);
  }
  if (nginxError !== null) {
    partialDetailParts.push(`nginx source degraded: ${nginxError}`);
  }
  const detail =
    partialDetailParts.length > 0
      ? partialDetailParts.join('; ').slice(0, 512)
      : undefined;

  const status =
    gap !== null ? 'gap' : bounded.finalEvents.length > 0 ? 'events' : 'idle';
  return NodeRouteLogsPageWriterSchema.parse({
    schema: NODE_ROUTE_LOGS_PAGE_SCHEMA_ID,
    status,
    sources: activeSources,
    events: bounded.finalEvents,
    nextCursor,
    returnedBytes: bounded.returnedBytes,
    truncated: bounded.truncated,
    ...(metrics !== undefined ? { metrics } : {}),
    ...(gap !== null ? { gap } : {}),
    ...(detail !== undefined ? { detail } : {}),
  });
}
