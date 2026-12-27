import { lstat } from 'node:fs/promises';
import { presenceOf } from '../../../../src/fs-presence.ts';
import type { HostAppsProfile } from '../../host-apps/profile.ts';
import {
  type TrafficSwitchClient,
  trafficSwitchClient,
} from '../../traffic-switch/client.ts';
import type { TrafficSwitchRequestsResponse } from '../../traffic-switch/contract.ts';
import { readTrafficSwitchNodePolicy } from '../../traffic-switch/node-install.ts';
import {
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from '../../traffic-switch/node-layout.ts';
import { createDefaultNginxFragmentDriver } from '../route/driver.ts';
import type {
  NodeRouteLogEventWriter,
  NodeRouteLogsReadParsedInput,
} from './contract.ts';
import type { ParsedRouteLogsCursor } from './cursor.ts';
import { readNginxAccessLogFile } from './nginx-access.ts';
import { type NginxLogLine, nginxLineReader } from './nginx-log-format.ts';
import type {
  DiscoveredNginxAccessSource,
  NodeRouteAttributionIndex,
} from './route-index.ts';
import {
  matchesRouteStatusClass,
  routePathPrefixMatches,
  sanitizeRouteHost,
  sanitizeRouteMethod,
  sanitizeRoutePath,
  sanitizeRouteRequestId,
} from './sanitize.ts';

export type SwitchClientLike = Pick<
  TrafficSwitchClient,
  'status' | 'requests' | 'metrics'
>;

export type RouteLogsGap = {
  readonly reason: 'switch-restarted' | 'ring-evicted' | 'log-rotated';
  readonly detail?: string;
};

export interface CollectedRouteEvent {
  readonly event: NodeRouteLogEventWriter;
  readonly switchSeq?: number;
  readonly nginxPos?: {
    readonly sourceKey: string;
    readonly inode: string;
    readonly endOffset: number;
  };
}

export interface NginxReadMeta {
  readonly inode: string;
  readonly resumeOffset: number;
}

export function routeLogsErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function hasPerRequestFilters(input: NodeRouteLogsReadParsedInput): boolean {
  return (
    input.method !== undefined ||
    input.statusClass !== undefined ||
    input.pathPrefix !== undefined ||
    input.since !== undefined
  );
}

export function hasIdentityOrHostFilters(input: NodeRouteLogsReadParsedInput): boolean {
  return (
    input.project !== undefined ||
    input.deployment !== undefined ||
    input.routeId !== undefined ||
    input.host !== undefined
  );
}

function eventMatchesFilter(
  ev: NodeRouteLogEventWriter,
  input: NodeRouteLogsReadParsedInput,
  sinceMs: number | null,
): boolean {
  if (input.project !== undefined && ev.projectId !== input.project) return false;
  if (input.deployment !== undefined && ev.deploymentId !== input.deployment)
    return false;
  if (input.routeId !== undefined && ev.routeId !== input.routeId) return false;
  if (input.host !== undefined && ev.host !== sanitizeRouteHost(input.host)) return false;
  if (input.method !== undefined && ev.method !== sanitizeRouteMethod(input.method)) {
    return false;
  }
  if (
    input.statusClass !== undefined &&
    !matchesRouteStatusClass(ev.status, input.statusClass)
  ) {
    return false;
  }
  if (input.pathPrefix !== undefined && !ev.path.startsWith(input.pathPrefix)) {
    return false;
  }
  if (sinceMs !== null) {
    const evMs = Date.parse(ev.time);
    if (!Number.isFinite(evMs) || evMs < sinceMs) return false;
  }
  return true;
}

export async function resolveSwitchClient(
  wantSwitch: boolean,
  options: {
    readonly switchLayout?: TrafficSwitchNodeLayout;
    readonly switchClient?: SwitchClientLike | null;
  },
): Promise<{
  readonly configured: boolean;
  readonly client: SwitchClientLike | null;
  readonly presenceError: string | null;
}> {
  if (options.switchClient !== undefined) {
    return {
      configured: options.switchClient !== null,
      client: options.switchClient,
      presenceError: null,
    };
  }
  if (!wantSwitch) return { configured: false, client: null, presenceError: null };
  const layout = options.switchLayout ?? trafficSwitchNodeLayout();
  const [socketPresence, policyPresence] = await Promise.all([
    presenceOf(() => lstat(layout.controlSocket)),
    presenceOf(async () => readTrafficSwitchNodePolicy(layout.settingsDirectory)),
  ]);
  if (socketPresence.status === 'unavailable') {
    return {
      configured: true,
      client: null,
      presenceError: routeLogsErrorMessage(socketPresence.cause),
    };
  }
  if (socketPresence.status === 'ok') {
    if (!socketPresence.value.isSocket()) {
      return {
        configured: true,
        client: null,
        presenceError: 'traffic switch control path is not a Unix socket',
      };
    }
    return {
      configured: true,
      client: trafficSwitchClient({
        socketPath: layout.controlSocket,
        statusTimeoutMs: 2_500,
      }),
      presenceError: null,
    };
  }
  if (policyPresence.status === 'unavailable') {
    return {
      configured: true,
      client: null,
      presenceError: routeLogsErrorMessage(policyPresence.cause),
    };
  }
  if (policyPresence.status === 'ok' && policyPresence.value !== null) {
    return {
      configured: true,
      client: trafficSwitchClient({
        socketPath: layout.controlSocket,
        statusTimeoutMs: 2_500,
      }),
      presenceError: null,
    };
  }
  return { configured: false, client: null, presenceError: null };
}

export function mapSwitchEvents(
  rawEvents: TrafficSwitchRequestsResponse['events'],
  index: NodeRouteAttributionIndex,
  input: NodeRouteLogsReadParsedInput,
  sinceMs: number | null,
): CollectedRouteEvent[] {
  const out: CollectedRouteEvent[] = [];
  for (const ev of rawEvents) {
    const host = sanitizeRouteHost(ev.host);
    const reqPath = sanitizeRoutePath(ev.path);
    const attr = index.lookupBySwitchService(ev.service, host, reqPath);
    const mapped: NodeRouteLogEventWriter = {
      time: ev.time,
      projectId: attr?.projectId ?? null,
      deploymentId: attr?.deploymentId ?? null,
      environment: attr?.environment ?? null,
      routeId: attr?.routeId ?? null,
      service: ev.service || null,
      host,
      method: sanitizeRouteMethod(ev.method),
      path: reqPath,
      status: ev.status,
      durationMs: ev.durationMs,
      source: 'switch',
      requestId: sanitizeRouteRequestId(ev.requestId),
    };
    if (eventMatchesFilter(mapped, input, sinceMs)) {
      out.push({ event: mapped, switchSeq: ev.seq });
    }
  }
  return out;
}

export async function readEffectiveNginxText(
  wantNginx: boolean,
  profile: HostAppsProfile | null,
  readEffectiveNginx?: () => Promise<string | null>,
): Promise<string | null> {
  if (!wantNginx) return null;
  if (readEffectiveNginx !== undefined) {
    // tolerates: unavailable nginx -T still allows node-owned profile.routes.logging sources to be read.
    return readEffectiveNginx().catch(() => null);
  }
  if (profile?.routes?.includeRoot !== undefined) {
    const driver = createDefaultNginxFragmentDriver(profile.routes.executable);
    // tolerates: unavailable nginx -T falls back cleanly to profile.routes.logging sources.
    const res = await driver.effectiveConfig().catch(() => null);
    return res?.status === 'ok' ? res.text : null;
  }
  return null;
}

/** Reads a line of a log in the first of its formats that could have written it. */
function lineReaderOf(
  { formats }: DiscoveredNginxAccessSource,
  declared: NodeRouteAttributionIndex['nginxFormats'],
): { read: (line: string) => NginxLogLine | null; undeclared: string | null } {
  const readers = formats.flatMap((name) => {
    const format = declared.get(name);
    return format === undefined ? [] : [nginxLineReader(format)];
  });
  return {
    read: (line) => {
      for (const reader of readers) {
        const read = reader(line);
        if (read !== null) return read;
      }
      return null;
    },
    undeclared: formats.find((name) => !declared.has(name)) ?? null,
  };
}

export async function collectNginxRouteEvents(input: {
  readonly index: NodeRouteAttributionIndex;
  readonly parsedCursor: ParsedRouteLogsCursor | null;
  readonly request: NodeRouteLogsReadParsedInput;
  readonly sinceMs: number | null;
  readonly suppressSwitchServed: boolean;
  readonly switchServedRoutes: ReadonlyArray<{
    readonly hosts: readonly string[];
    readonly pathPrefix: string;
  }>;
}): Promise<{
  readonly readableCount: number;
  readonly error: string | null;
  readonly gap: RouteLogsGap | null;
  readonly hasMore: boolean;
  readonly nextNginxPos: Record<string, { inode: string; offset: number }>;
  readonly readMeta: ReadonlyMap<string, NginxReadMeta>;
  readonly events: CollectedRouteEvent[];
}> {
  const {
    index,
    parsedCursor,
    request,
    sinceMs,
    suppressSwitchServed,
    switchServedRoutes,
  } = input;
  const isServedBySwitch = (host: string, reqPath: string): boolean => {
    if (!suppressSwitchServed) return false;
    for (const route of switchServedRoutes) {
      if (route.hosts.length > 0 && !route.hosts.includes(host)) continue;
      if (routePathPrefixMatches(route.pathPrefix, reqPath)) return true;
    }
    return false;
  };

  let readableCount = 0;
  let error: string | null = null;
  let gap: RouteLogsGap | null = null;
  let hasMore = false;
  const nextNginxPos: Record<string, { inode: string; offset: number }> = {};
  const readMeta = new Map<string, NginxReadMeta>();
  const events: CollectedRouteEvent[] = [];

  for (const src of index.nginxSources) {
    const prev = parsedCursor?.nginxPos?.[src.key];
    const read = await readNginxAccessLogFile({
      file: src.file,
      ...(prev ? { previous: prev } : {}),
    });
    if (read.status === 'absent') continue;
    if (read.status === 'unreadable') {
      error = error ?? read.detail;
      continue;
    }
    const lines = lineReaderOf(src, index.nginxFormats);
    if (lines.undeclared !== null)
      error ??= `the nginx configuration declares no log_format ${lines.undeclared}, so ${src.file} cannot be read`;
    readableCount += 1;
    if (read.hasMore) hasMore = true;
    if (read.rotated && prev !== undefined && gap === null) {
      gap = {
        reason: 'log-rotated',
        detail: `nginx access log rotated for ${src.primaryDomain || src.key}`,
      };
    }
    nextNginxPos[src.key] = { inode: read.inode, offset: read.nextOffset };
    readMeta.set(src.key, { inode: read.inode, resumeOffset: read.resumeOffset });
    for (const rawLine of read.lines) {
      const line = lines.read(rawLine.text.trimEnd());
      if (line === null) continue;
      const { at, status, method } = line;
      if (at === null || status === null || method === null || line.path === null)
        continue;
      const host = sanitizeRouteHost(line.host ?? src.primaryDomain);
      const reqPath = sanitizeRoutePath(line.path);
      if (isServedBySwitch(host, reqPath)) continue;
      const attr = index.lookupByHostPath(host, reqPath) ?? src.attribution;
      const mapped: NodeRouteLogEventWriter = {
        time: at,
        projectId: attr?.projectId ?? null,
        deploymentId: attr?.deploymentId ?? null,
        environment: attr?.environment ?? null,
        routeId: attr?.routeId ?? null,
        service: null,
        host,
        method: sanitizeRouteMethod(method),
        path: reqPath,
        status,
        durationMs: line.durationMs,
        source: 'nginx',
        requestId: sanitizeRouteRequestId(line.requestId),
      };
      if (eventMatchesFilter(mapped, request, sinceMs)) {
        events.push({
          event: mapped,
          nginxPos: {
            sourceKey: src.key,
            inode: read.inode,
            endOffset: rawLine.endOffset,
          },
        });
      }
    }
  }
  return { readableCount, error, gap, hasMore, nextNginxPos, readMeta, events };
}

export function applyBoundsAndRewind(input: {
  readonly collected: readonly CollectedRouteEvent[];
  readonly request: NodeRouteLogsReadParsedInput;
  readonly parsedCursor: ParsedRouteLogsCursor | null;
  readonly initialTruncated: boolean;
  readonly initialSwitchPos: { epoch: string; seq: number } | undefined;
  readonly initialNginxPos: Record<string, { inode: string; offset: number }>;
  readonly nginxReadMeta: ReadonlyMap<string, NginxReadMeta>;
}): {
  readonly finalEvents: NodeRouteLogEventWriter[];
  readonly returnedBytes: number;
  readonly truncated: boolean;
  readonly nextSwitchPos: { epoch: string; seq: number } | undefined;
  readonly nextNginxPos: Record<string, { inode: string; offset: number }>;
} {
  const sorted = [...input.collected].sort((left, right) =>
    left.event.time.localeCompare(right.event.time),
  );
  let truncated = input.initialTruncated;
  let trimmedForward = false;
  let bounded = sorted;
  const droppedAfter: CollectedRouteEvent[] = [];

  if (sorted.length > input.request.limit) {
    truncated = true;
    if (input.request.cursor !== undefined) {
      bounded = sorted.slice(0, input.request.limit);
      droppedAfter.push(...sorted.slice(input.request.limit));
      trimmedForward = true;
    } else {
      bounded = sorted.slice(-input.request.limit);
    }
  }

  const finalEvents: NodeRouteLogEventWriter[] = [];
  let returnedBytes = 0;
  let lastReturnedSwitchSeq: number | undefined;
  const lastReturnedNginxPos = new Map<string, { inode: string; offset: number }>();

  for (let i = 0; i < bounded.length; i += 1) {
    const item = bounded[i];
    if (item === undefined) continue;
    const size = Buffer.byteLength(JSON.stringify(item.event), 'utf8') + 1;
    if (finalEvents.length > 0 && returnedBytes + size > input.request.maxBytes) {
      truncated = true;
      trimmedForward = true;
      droppedAfter.push(...bounded.slice(i));
      break;
    }
    finalEvents.push(item.event);
    returnedBytes += size;
    if (item.switchSeq !== undefined) lastReturnedSwitchSeq = item.switchSeq;
    if (item.nginxPos !== undefined) {
      const existing = lastReturnedNginxPos.get(item.nginxPos.sourceKey);
      const nextOff =
        existing && existing.inode === item.nginxPos.inode
          ? Math.max(existing.offset, item.nginxPos.endOffset)
          : item.nginxPos.endOffset;
      lastReturnedNginxPos.set(item.nginxPos.sourceKey, {
        inode: item.nginxPos.inode,
        offset: nextOff,
      });
    }
  }

  let nextSwitchPos = input.initialSwitchPos;
  const nextNginxPos = { ...input.initialNginxPos };

  if (trimmedForward && droppedAfter.length > 0) {
    let firstDroppedSwitchSeq: number | undefined;
    const droppedNginxKeys = new Set<string>();
    for (const item of droppedAfter) {
      if (item.switchSeq !== undefined) {
        firstDroppedSwitchSeq =
          firstDroppedSwitchSeq === undefined
            ? item.switchSeq
            : Math.min(firstDroppedSwitchSeq, item.switchSeq);
      }
      if (item.nginxPos !== undefined) {
        droppedNginxKeys.add(item.nginxPos.sourceKey);
      }
    }
    if (firstDroppedSwitchSeq !== undefined && nextSwitchPos !== undefined) {
      const safeSeq =
        lastReturnedSwitchSeq ??
        (input.parsedCursor?.switchPos?.epoch === nextSwitchPos.epoch
          ? input.parsedCursor.switchPos.seq
          : Math.max(0, firstDroppedSwitchSeq - 1));
      nextSwitchPos = { epoch: nextSwitchPos.epoch, seq: safeSeq };
    }
    for (const key of droppedNginxKeys) {
      const returnedPos = lastReturnedNginxPos.get(key);
      if (returnedPos !== undefined) {
        nextNginxPos[key] = returnedPos;
      } else {
        const meta = input.nginxReadMeta.get(key);
        if (meta !== undefined) {
          nextNginxPos[key] = { inode: meta.inode, offset: meta.resumeOffset };
        }
      }
    }
  }

  return { finalEvents, returnedBytes, truncated, nextSwitchPos, nextNginxPos };
}
