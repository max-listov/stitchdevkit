import type { TrafficSwitchMetricsResponse } from '../../traffic-switch/contract.ts';
import type {
  NodeRouteL7MetricsWriter,
  NodeRouteLogEventWriter,
  NodeRouteLogsReadParsedInput,
} from './contract.ts';
import type { NodeRouteAttributionIndex } from './route-index.ts';
import { sanitizeRouteHost } from './sanitize.ts';

function roundMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1000) / 1000;
}

function roundRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function emptyCounts() {
  return { total: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, other: 0 };
}

function addCount(counts: ReturnType<typeof emptyCounts>, status: number): void {
  counts.total += 1;
  if (status >= 200 && status < 300) counts.s2xx += 1;
  else if (status >= 300 && status < 400) counts.s3xx += 1;
  else if (status >= 400 && status < 500) counts.s4xx += 1;
  else if (status >= 500 && status < 600) counts.s5xx += 1;
  else counts.other += 1;
}

function mergeCounts(
  left: ReturnType<typeof emptyCounts>,
  right: ReturnType<typeof emptyCounts>,
) {
  return {
    total: left.total + right.total,
    s2xx: left.s2xx + right.s2xx,
    s3xx: left.s3xx + right.s3xx,
    s4xx: left.s4xx + right.s4xx,
    s5xx: left.s5xx + right.s5xx,
    other: left.other + right.other,
  };
}

function computeQuantilesFromSamples(samples: readonly number[]): {
  p50: number | null;
  p75: number | null;
  p95: number | null;
} {
  if (samples.length === 0) return { p50: null, p75: null, p95: null };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => {
    const idx = Math.max(
      0,
      Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1),
    );
    return roundMs(sorted[idx] ?? 0);
  };
  return { p50: at(0.5), p75: at(0.75), p95: at(0.95) };
}

function weightedLatency(
  items: ReadonlyArray<{
    readonly weight: number;
    readonly latencyMs: { p50: number | null; p75: number | null; p95: number | null };
  }>,
): { p50: number | null; p75: number | null; p95: number | null } {
  const combine = (
    pick: (l: {
      p50: number | null;
      p75: number | null;
      p95: number | null;
    }) => number | null,
  ) => {
    let weightedSum = 0;
    let totalWeight = 0;
    for (const item of items) {
      const value = pick(item.latencyMs);
      if (value === null || item.weight <= 0) continue;
      weightedSum += value * item.weight;
      totalWeight += item.weight;
    }
    return totalWeight > 0 ? roundMs(weightedSum / totalWeight) : null;
  };
  return {
    p50: combine((l) => l.p50),
    p75: combine((l) => l.p75),
    p95: combine((l) => l.p95),
  };
}

/**
 * Project a raw Go `traffic-switch-metrics/v1` response into the public `NodeRouteL7MetricsWriter`
 * contract, attributing switch services using each service's real hosts and `pathPrefix`.
 */
export function projectTrafficSwitchMetricsToL7(
  raw: TrafficSwitchMetricsResponse,
  index: Pick<NodeRouteAttributionIndex, 'lookupBySwitchService'> | null,
  switchServiceRoutes?: ReadonlyMap<
    string,
    { readonly hosts: readonly string[]; readonly pathPrefix: string }
  >,
): NodeRouteL7MetricsWriter {
  return {
    windowSec: raw.windowSec,
    capturedAt: raw.capturedAt,
    source: 'switch',
    summary: {
      counts: raw.summary.counts,
      rps: raw.summary.rps,
      errorRate: raw.summary.errorRate,
      latencyMs: raw.summary.latencyMs,
    },
    buckets: raw.buckets.map((bucket) => ({
      start: bucket.start,
      counts: bucket.counts,
      rps: bucket.rps,
      latencyMs: bucket.latencyMs,
    })),
    routes: raw.services.map((svc) => {
      const routeSpec = switchServiceRoutes?.get(svc.service);
      const primaryHost = routeSpec?.hosts[0] ?? '';
      const pathPrefix = routeSpec?.pathPrefix ?? '/';
      const attr =
        index?.lookupBySwitchService(svc.service, primaryHost, pathPrefix) ?? null;
      return {
        projectId: attr?.projectId ?? null,
        deploymentId: attr?.deploymentId ?? null,
        routeId: attr?.routeId ?? null,
        service: svc.service,
        host: primaryHost || attr?.domains[0] || null,
        counts: svc.counts,
        rps: svc.rps,
        errorRate: svc.errorRate,
        latencyMs: svc.latencyMs,
      };
    }),
  };
}

/**
 * Narrow a projected switch metrics snapshot to routes matching identity/host filters when no
 * per-request filters (`method`/`statusClass`/`pathPrefix`/`since`) are active.
 */
export function filterProjectedSwitchMetrics(
  metrics: NodeRouteL7MetricsWriter,
  input: Pick<
    NodeRouteLogsReadParsedInput,
    'project' | 'deployment' | 'routeId' | 'host'
  >,
): NodeRouteL7MetricsWriter {
  const cleanHost = input.host !== undefined ? sanitizeRouteHost(input.host) : undefined;
  const routes = metrics.routes.filter((route) => {
    if (input.project !== undefined && route.projectId !== input.project) return false;
    if (input.deployment !== undefined && route.deploymentId !== input.deployment)
      return false;
    if (input.routeId !== undefined && route.routeId !== input.routeId) return false;
    if (cleanHost !== undefined && route.host !== cleanHost) return false;
    return true;
  });
  let summaryCounts = emptyCounts();
  for (const route of routes) {
    summaryCounts = mergeCounts(summaryCounts, route.counts);
  }
  const summaryLatency =
    routes.length === 1 && routes[0] !== undefined
      ? routes[0].latencyMs
      : weightedLatency(
          routes.map((route) => ({
            weight: route.counts.total,
            latencyMs: route.latencyMs,
          })),
        );
  const allRoutesMatched = routes.length === metrics.routes.length;
  return {
    windowSec: metrics.windowSec,
    capturedAt: metrics.capturedAt,
    source: metrics.source,
    summary: {
      counts: summaryCounts,
      rps: metrics.windowSec > 0 ? roundRate(summaryCounts.total / metrics.windowSec) : 0,
      errorRate:
        summaryCounts.total > 0 ? roundRate(summaryCounts.s5xx / summaryCounts.total) : 0,
      latencyMs: summaryLatency,
    },
    buckets: allRoutesMatched ? metrics.buckets : [],
    routes,
  };
}

/**
 * Combine switch sliding L7 metrics and nginx-only trailing-window L7 metrics into one `mixed`
 * aggregate without discarding the Go switch's full 60-minute sliding window.
 */
export function mergeL7Metrics(input: {
  readonly switchMetrics: NodeRouteL7MetricsWriter;
  readonly nginxMetrics: NodeRouteL7MetricsWriter;
  readonly now: Date;
}): NodeRouteL7MetricsWriter {
  const { switchMetrics, nginxMetrics, now } = input;
  const windowSec = Math.max(switchMetrics.windowSec, nginxMetrics.windowSec);
  const summaryCounts = mergeCounts(
    switchMetrics.summary.counts,
    nginxMetrics.summary.counts,
  );
  const summaryLatency = weightedLatency([
    {
      weight: switchMetrics.summary.counts.total,
      latencyMs: switchMetrics.summary.latencyMs,
    },
    {
      weight: nginxMetrics.summary.counts.total,
      latencyMs: nginxMetrics.summary.latencyMs,
    },
  ]);

  const bucketMap = new Map<string, NodeRouteL7MetricsWriter['buckets'][number]>();
  for (const bucket of switchMetrics.buckets) {
    bucketMap.set(bucket.start, bucket);
  }
  for (const bucket of nginxMetrics.buckets) {
    const existing = bucketMap.get(bucket.start);
    if (!existing) {
      bucketMap.set(bucket.start, bucket);
    } else {
      const counts = mergeCounts(existing.counts, bucket.counts);
      bucketMap.set(bucket.start, {
        start: bucket.start,
        counts,
        rps: roundRate(counts.total / 60),
        latencyMs: weightedLatency([
          { weight: existing.counts.total, latencyMs: existing.latencyMs },
          { weight: bucket.counts.total, latencyMs: bucket.latencyMs },
        ]),
      });
    }
  }

  return {
    windowSec,
    capturedAt: now.toISOString(),
    source: 'mixed',
    summary: {
      counts: summaryCounts,
      rps: windowSec > 0 ? roundRate(summaryCounts.total / windowSec) : 0,
      errorRate:
        summaryCounts.total > 0 ? roundRate(summaryCounts.s5xx / summaryCounts.total) : 0,
      latencyMs: summaryLatency,
    },
    buckets: [...bucketMap.values()].sort((left, right) =>
      left.start.localeCompare(right.start),
    ),
    routes: [...switchMetrics.routes, ...nginxMetrics.routes],
  };
}

/**
 * Aggregate L7 status counts, 1-minute buckets, per-route summaries, RPS, error rate, and
 * nullable latency quantiles over a slice of parsed events (never fabricates `0` quantiles when
 * `durationMs` is absent).
 */
export function computeEventsL7Metrics(input: {
  readonly events: readonly NodeRouteLogEventWriter[];
  readonly now: Date;
  readonly windowMinutes: number;
  readonly source: 'switch' | 'nginx' | 'mixed' | 'none';
}): NodeRouteL7MetricsWriter {
  const windowMinutes = Math.max(1, Math.min(60, Math.trunc(input.windowMinutes)));
  const windowSec = windowMinutes * 60;
  const nowMinute = Math.floor(input.now.getTime() / 60_000);
  const startMinute = nowMinute - windowMinutes + 1;

  const summaryCounts = emptyCounts();
  const summaryLatencies: number[] = [];
  const buckets = new Map<
    number,
    { counts: ReturnType<typeof emptyCounts>; latencies: number[] }
  >();
  const routes = new Map<
    string,
    {
      projectId: string | null;
      deploymentId: string | null;
      routeId: string | null;
      service: string | null;
      host: string | null;
      counts: ReturnType<typeof emptyCounts>;
      latencies: number[];
    }
  >();

  for (const ev of input.events) {
    const ms = Date.parse(ev.time);
    if (!Number.isFinite(ms)) continue;
    const minute = Math.floor(ms / 60_000);
    if (minute < startMinute || minute > nowMinute) continue;

    addCount(summaryCounts, ev.status);
    if (ev.durationMs !== null) summaryLatencies.push(ev.durationMs);

    let bucket = buckets.get(minute);
    if (!bucket) {
      bucket = { counts: emptyCounts(), latencies: [] };
      buckets.set(minute, bucket);
    }
    addCount(bucket.counts, ev.status);
    if (ev.durationMs !== null) bucket.latencies.push(ev.durationMs);

    const routeKey = `${ev.projectId ?? ''}|${ev.deploymentId ?? ''}|${ev.routeId ?? ''}|${ev.service ?? ''}|${ev.host}`;
    let routeEntry = routes.get(routeKey);
    if (!routeEntry) {
      routeEntry = {
        projectId: ev.projectId,
        deploymentId: ev.deploymentId,
        routeId: ev.routeId,
        service: ev.service,
        host: ev.host || null,
        counts: emptyCounts(),
        latencies: [],
      };
      routes.set(routeKey, routeEntry);
    }
    addCount(routeEntry.counts, ev.status);
    if (ev.durationMs !== null) routeEntry.latencies.push(ev.durationMs);
  }

  const bucketItems = [...buckets.entries()]
    .sort(([left], [right]) => left - right)
    .map(([minute, entry]) => ({
      start: new Date(minute * 60_000).toISOString(),
      counts: entry.counts,
      rps: roundRate(entry.counts.total / 60),
      latencyMs: computeQuantilesFromSamples(entry.latencies),
    }));

  const routeItems = [...routes.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, entry]) => ({
      projectId: entry.projectId,
      deploymentId: entry.deploymentId,
      routeId: entry.routeId,
      service: entry.service,
      host: entry.host,
      counts: entry.counts,
      rps: roundRate(entry.counts.total / windowSec),
      errorRate:
        entry.counts.total > 0 ? roundRate(entry.counts.s5xx / entry.counts.total) : 0,
      latencyMs: computeQuantilesFromSamples(entry.latencies),
    }));

  return {
    windowSec,
    capturedAt: input.now.toISOString(),
    source: input.source,
    summary: {
      counts: summaryCounts,
      rps: roundRate(summaryCounts.total / windowSec),
      errorRate:
        summaryCounts.total > 0 ? roundRate(summaryCounts.s5xx / summaryCounts.total) : 0,
      latencyMs: computeQuantilesFromSamples(summaryLatencies),
    },
    buckets: bucketItems,
    routes: routeItems,
  };
}
