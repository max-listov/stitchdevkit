import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { journalLogSource } from '../log-follow/source.ts';
import type { HostAppIdentity } from './contract.ts';
import { type HostAppsLogSlice, HostAppsLogSliceSchema } from './contract-events.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
  passportOfDevStandEntry,
} from './dev-stand-discovery.ts';
import type { DiscoveredDevStandUnit } from './discovered-unit.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import {
  createHostAppsLogCursorStore,
  type HostAppsLogCursorState,
} from './log-cursors.ts';
import { readHostAppsFileLog } from './log-file-reader.ts';
import {
  type HostAppsLogEntry,
  type HostAppsLogQueryOptions,
  normalizeDriverJournalEntries,
  parseLogSinceInstant,
} from './log-query.ts';
import { inspectCatalogLogTargets } from './logs.ts';
import { selector } from './row-projection.ts';

/** One discovered DEV-stand or quick-run entry paired with its platform log source. */
interface DiscoveredDevStandLogTarget {
  readonly entry: DiscoveredDevStandUnit;
  readonly source:
    | { readonly kind: 'journal'; readonly unit: string }
    | { readonly kind: 'file'; readonly logPath: string };
}

type LogCursorStore = Pick<
  ReturnType<typeof createHostAppsLogCursorStore>,
  'issue' | 'read'
>;

const MEMORY_CURSOR_TTL_MS = 15 * 60 * 1_000;
const MEMORY_CURSOR_TOMBSTONE_MS = 24 * 60 * 60 * 1_000;
const MEMORY_CURSOR_MAX = 256;

function createInMemoryLogCursorStore(now: () => Date): LogCursorStore {
  const active = new Map<string, HostAppsLogCursorState>();
  const expired = new Map<string, number>();

  function prune(currentMs: number): void {
    for (const [token, state] of active) {
      if (Date.parse(state.expiresAt) <= currentMs) {
        active.delete(token);
        expired.set(token, currentMs + MEMORY_CURSOR_TOMBSTONE_MS);
      }
    }
    for (const [token, untilMs] of expired) {
      if (untilMs <= currentMs) expired.delete(token);
    }
    while (active.size > MEMORY_CURSOR_MAX) {
      const oldest = active.keys().next().value;
      if (oldest === undefined) break;
      active.delete(oldest);
    }
  }

  return {
    async issue(state, options = {}) {
      options.signal?.throwIfAborted();
      const issued = now();
      prune(issued.getTime());
      const token = `hal1_${randomBytes(32).toString('base64url')}`;
      active.set(token, {
        ...state,
        schema: 'host-apps-log-cursor-state/v1',
        issuedAt: issued.toISOString(),
        expiresAt: new Date(issued.getTime() + MEMORY_CURSOR_TTL_MS).toISOString(),
      });
      return token;
    },
    async read(token, options = {}) {
      options.signal?.throwIfAborted();
      const currentMs = now().getTime();
      prune(currentMs);
      const found = active.get(token);
      if (found !== undefined) return { status: 'ok', state: found };
      if (expired.has(token)) return { status: 'expired' };
      return { status: 'unavailable' };
    },
  };
}

/**
 * Decorate `logSlice` and `logs` so `devkit apps logs` resolves managed DEV-stand and
 * quick-run targets (Linux `systemd`/`journald` and macOS `launchd` log files) using the
 * exact selectors, `alias/process`, and unique aliases shown by `devkit apps list --json`.
 */
export function createDevStandLogDecorator(config: {
  readonly baseLogSlice: (
    target: string,
    lines?: number,
    cursor?: string,
    options?: HostAppsLogQueryOptions,
  ) => Promise<HostAppsLogSlice>;
  readonly discoverTargets: () => Promise<readonly DiscoveredDevStandLogTarget[]>;
  readonly catalogFile?: string;
  readonly stateRoot?: string;
  readonly driver?: HostAppsDriver;
  readonly now: () => Date;
}) {
  const resolvedStateRoot =
    config.stateRoot ??
    (config.catalogFile !== undefined ? path.dirname(config.catalogFile) : undefined);
  const cursorStore: LogCursorStore =
    resolvedStateRoot !== undefined
      ? createHostAppsLogCursorStore({
          directory: path.join(resolvedStateRoot, 'log-cursors'),
          now: config.now,
        })
      : createInMemoryLogCursorStore(config.now);

  async function logSlice(
    target: string,
    lines = 100,
    cursor?: string,
    options: HostAppsLogQueryOptions = {},
  ): Promise<HostAppsLogSlice> {
    options.signal?.throwIfAborted();
    const boundedLines = Math.min(Math.max(lines, 1), 1_000);
    const sinceInstant =
      options.since !== undefined
        ? parseLogSinceInstant(options.since, config.now())
        : null;
    if (options.since !== undefined && sinceInstant === null) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'invalid-query',
      });
    }
    const match =
      options.match !== undefined && options.match.length > 0 ? options.match : undefined;

    const [catalogInfo, discoveredTargets] = await Promise.all([
      config.catalogFile !== undefined
        ? inspectCatalogLogTargets(config.catalogFile, target)
        : Promise.resolve(null),
      config.discoverTargets(),
    ]);
    options.signal?.throwIfAborted();

    const catalogUnits = catalogInfo?.catalogUnits ?? new Set<string>();
    const usedSelectors = new Set(catalogInfo?.usedSelectors ?? []);
    const eligibleTargets = discoveredTargets.filter(
      (item) => item.entry.validUnit && !catalogUnits.has(item.entry.unit),
    );
    if (eligibleTargets.length === 0) {
      return config.baseLogSlice(target, lines, cursor, options);
    }

    const passports = await loadDevStandPassportsByRoot(
      eligibleTargets.map((item) => item.entry),
    );
    options.signal?.throwIfAborted();

    const matched: Array<{
      readonly item: DiscoveredDevStandLogTarget;
      readonly identity: HostAppIdentity;
      readonly targetSelector: string;
    }> = [];
    for (const item of eligibleTargets) {
      const passport = passportOfDevStandEntry(passports, item.entry);
      const identity = hostAppIdentityOfDevStandUnit(item.entry, passport, usedSelectors);
      const targetSelector = selector(identity);
      if (
        targetSelector === target ||
        item.entry.standId === target ||
        `${item.entry.standId}/${item.entry.roleId}` === target
      ) {
        matched.push({ item, identity, targetSelector });
      }
    }

    if (matched.length === 0) {
      return config.baseLogSlice(target, lines, cursor, options);
    }
    if (
      matched.length > 1 ||
      (catalogInfo !== null && catalogInfo.candidates.length > 0)
    ) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'ambiguous-target',
      });
    }
    const chosen = matched[0];
    if (!chosen) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'target-unavailable',
      });
    }

    options.onSource?.(
      chosen.item.source.kind === 'file'
        ? { files: [chosen.item.source.logPath], commands: [] }
        : journalLogSource({ unit: chosen.item.source.unit }),
    );
    const sourceSha256 = canonicalDigest(chosen.item.source);
    let backend: HostAppsLogCursorState['backend'] | undefined;
    if (cursor) {
      const resumed = await cursorStore.read(cursor, options);
      if (resumed.status === 'expired') {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'expired',
        });
      }
      if (resumed.status === 'unavailable') {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'unavailable',
          reason: 'cursor-unavailable',
        });
      }
      if (
        canonicalJson(resumed.state.identity) !== canonicalJson(chosen.identity) ||
        resumed.state.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA
      ) {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'gap',
          reason: 'identity-changed',
        });
      }
      if (resumed.state.sourceSha256 !== sourceSha256) {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'gap',
          reason: 'source-changed',
        });
      }
      backend = resumed.state.backend;
    }

    let sourceResult:
      | {
          status: 'ok';
          lines: string[];
          entries: HostAppsLogEntry[];
          backend: HostAppsLogCursorState['backend'];
        }
      | {
          status: 'gap';
          reason: 'source-rotated' | 'source-truncated' | 'journal-cursor-lost';
        }
      | { status: 'unavailable' };

    if (chosen.item.source.kind === 'journal') {
      if (!config.driver) {
        sourceResult = { status: 'unavailable' };
      } else {
        const journalCursor =
          backend?.kind === 'journal' ? (backend.cursor ?? undefined) : undefined;
        const observed = await config.driver.journal(
          chosen.item.source.unit,
          boundedLines,
          journalCursor,
          undefined,
          {
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(sinceInstant !== null ? { since: sinceInstant.toISOString() } : {}),
            ...(match !== undefined ? { match } : {}),
          },
        );
        if (observed.status === 'ok') {
          const entries = normalizeDriverJournalEntries({
            observed,
            boundedLines,
            resuming: journalCursor !== undefined,
            ...(sinceInstant !== null ? { sinceMs: sinceInstant.getTime() } : {}),
            ...(match !== undefined ? { match } : {}),
          });
          sourceResult = {
            status: 'ok',
            lines: entries.map((entry) => entry.line),
            entries,
            backend: { kind: 'journal', cursor: observed.cursor },
          };
        } else {
          sourceResult =
            observed.status === 'gap'
              ? { status: 'gap', reason: 'journal-cursor-lost' }
              : { status: 'unavailable' };
        }
      }
    } else {
      const file = await readHostAppsFileLog({
        root: path.dirname(chosen.item.source.logPath),
        relativePath: path.basename(chosen.item.source.logPath),
        lines: boundedLines,
        cursor: backend?.kind === 'file' ? backend : undefined,
        ...(sinceInstant !== null ? { sinceMs: sinceInstant.getTime() } : {}),
        ...(match !== undefined ? { match } : {}),
        allowMissing: true,
        options,
      });
      sourceResult =
        file.status === 'ok'
          ? {
              status: 'ok',
              lines: file.lines,
              entries: file.entries,
              backend: { kind: 'file', ...file.cursor },
            }
          : file;
    }

    if (sourceResult.status === 'unavailable') {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'source-unavailable',
      });
    }
    if (sourceResult.status === 'gap') {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'gap',
        reason: sourceResult.reason,
      });
    }

    const byteLength = Buffer.byteLength(sourceResult.lines.join('\n'));
    if (byteLength > 1_048_576) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'source-unavailable',
      });
    }

    const nextCursor = await cursorStore.issue(
      {
        identity: chosen.identity,
        releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
        sourceSha256,
        backend: sourceResult.backend,
      },
      options,
    );

    return HostAppsLogSliceSchema.parse({
      schema: 'host-apps-log-slice/v1',
      status: 'ok',
      identity: chosen.identity,
      target: chosen.targetSelector,
      unit: chosen.item.entry.unit,
      releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
      catalogRevision: catalogInfo?.catalog.revision ?? 0,
      lines: sourceResult.lines,
      entries: sourceResult.entries,
      byteLength,
      cursor: nextCursor,
    });
  }

  async function logs(
    target: string,
    lines = 100,
    options?: HostAppsLogQueryOptions,
  ): Promise<string[]> {
    const result = await logSlice(target, lines, undefined, options);
    return result.status === 'ok' ? result.lines : [];
  }

  return { logSlice, logs };
}
