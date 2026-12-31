import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import type { ProductionRuntimeTarget } from '../contract/runtime-manifest.ts';
import { journalLogSource, type LogSource } from '../log-follow/source.ts';
import {
  createActiveRuntimeManifestInventoryReader,
  readActiveRuntimeManifestInventoryUnderLease,
} from '../read-only/active-runtime-manifest-inventory.ts';
import {
  activeRuntimeManifestSetPath,
  withRuntimeManifestRegistryLock,
} from '../runtime/manifest-registry.ts';
import { readHostAppsCatalog } from './catalog.ts';
import type { HostAppIdentity, HostAppsCatalog } from './contract.ts';
import { type HostAppsLogSlice, HostAppsLogSliceSchema } from './contract-events.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import type {
  createHostAppsLogCursorStore,
  HostAppsLogCursorState,
} from './log-cursors.ts';
import { readHostAppsFileLog } from './log-file-reader.ts';
import {
  type HostAppsLogEntry,
  type HostAppsLogQueryOptions,
  normalizeDriverJournalEntries,
  parseLogSinceInstant,
} from './log-query.ts';
import { catalogDigest, selector } from './row-projection.ts';

/**
 * Where one target's output actually is, or nothing when this node cannot say.
 *
 * A materialized manifest names the source: for a unit this engine
 * binds, it is derived from that binding, and a systemd target the engine did
 * not generate is refused at release time unless it states one. So an absent
 * source here is a manifest this engine never produced, and guessing one for it
 * is how the slice came to read the journal of a unit that appends to a file.
 *
 * The unit travels inside the resolved source rather than being read off the
 * target afterwards, because only a systemd target has one. A stored manifest
 * that pairs `journal` with anything else is not a source this node can read,
 * and it says so instead of reaching for a unit that is not there.
 */
function operatorLogSource(
  declaration: ProductionRuntimeTarget,
):
  | { kind: 'journal'; unit: string; namespace?: string }
  | { kind: 'file'; relativePath: string }
  | null {
  if (declaration.kind === 'docker' || declaration.kind === 'static') return null;
  const log = declaration.operator?.log;
  if (!log) return null;
  if (log.kind === 'file') return { kind: 'file', relativePath: log.relativePath };
  return declaration.kind === 'systemd'
    ? {
        kind: 'journal',
        unit: declaration.unit,
        ...(log.namespace ? { namespace: log.namespace } : {}),
      }
    : null;
}

/** The log itself, and the two files that say it is still this target's: a new release changes them first. */
function followedSource(
  source: NonNullable<ReturnType<typeof operatorLogSource>>,
  runtimeRoot: string,
  catalogFile: string,
): LogSource {
  const identity = [catalogFile, activeRuntimeManifestSetPath(runtimeRoot)];
  if (source.kind === 'file')
    return {
      files: [...identity, path.join(runtimeRoot, 'state', source.relativePath)],
      commands: [],
    };
  return { files: identity, commands: journalLogSource(source).commands };
}

interface CatalogLogCandidate {
  readonly deployment: HostAppsCatalog['deployments'][number];
  readonly identity: HostAppIdentity;
  readonly releaseSha: string;
  readonly declaration: ProductionRuntimeTarget;
}

/**
 * Inspect the host-apps catalog and active runtime manifests once for log target resolution.
 *
 * Returns matching catalog candidates alongside all catalog-owned unit names and selectors so
 * DEV-stand and quick-run decorators compute identical collision-free identities and detect
 * cross-catalog short-alias ambiguity without reading logs twice.
 */
export async function inspectCatalogLogTargets(
  catalogFile: string,
  target: string,
): Promise<{
  readonly catalog: HostAppsCatalog;
  readonly candidates: CatalogLogCandidate[];
  readonly catalogUnits: Set<string>;
  readonly usedSelectors: Set<string>;
  readonly inventoryUnavailable: boolean;
}> {
  const catalog = await readHostAppsCatalog(catalogFile);
  const candidates: CatalogLogCandidate[] = [];
  const catalogUnits = new Set<string>();
  const usedSelectors = new Set<string>();
  let inventoryUnavailable = false;
  for (const deployment of catalog.deployments) {
    const inventory = await createActiveRuntimeManifestInventoryReader({
      runtimeRoot: deployment.runtimeRoot,
    })();
    if (inventory.status !== 'ok') {
      inventoryUnavailable = true;
      continue;
    }
    const active = inventory.deployments.find(
      (entry) =>
        canonicalJson(entry.manifest.identity) === canonicalJson(deployment.identity),
    );
    if (!active) continue;
    for (const declaration of active.manifest.targets) {
      if (declaration.kind === 'systemd') {
        catalogUnits.add(declaration.unit);
      }
      if (
        declaration.kind === 'docker' ||
        declaration.kind === 'static' ||
        !declaration.operator
      )
        continue;
      const identity = { ...deployment.identity, targetId: declaration.id };
      const targetSelector = selector(identity);
      usedSelectors.add(targetSelector);
      if (
        targetSelector === target ||
        declaration.operator.app === target ||
        `${declaration.operator.app}/${declaration.operator.process ?? declaration.id}` ===
          target
      ) {
        candidates.push({
          deployment,
          identity,
          releaseSha: active.manifest.releaseSha,
          declaration,
        });
      }
    }
  }
  return { catalog, candidates, catalogUnits, usedSelectors, inventoryUnavailable };
}

/** Reads bounded, cursor-resumable log slices of the one target a selector names. */
export function createHostAppsLogReader(config: {
  catalogFile: string;
  logCursorStore: ReturnType<typeof createHostAppsLogCursorStore>;
  driver: HostAppsDriver;
  now?: () => Date;
}) {
  const { catalogFile, logCursorStore, driver } = config;
  const now = config.now ?? (() => new Date());

  async function logSlice(
    target: string,
    lines = 100,
    cursor?: string,
    options: HostAppsLogQueryOptions = {},
  ): Promise<HostAppsLogSlice> {
    options.signal?.throwIfAborted();
    const boundedLines = Math.min(Math.max(lines, 1), 1_000);
    const sinceInstant =
      options.since !== undefined ? parseLogSinceInstant(options.since, now()) : null;
    if (options.since !== undefined && sinceInstant === null) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'invalid-query',
      });
    }
    const match =
      options.match !== undefined && options.match.length > 0 ? options.match : undefined;
    const { catalog, candidates, inventoryUnavailable } = await inspectCatalogLogTargets(
      catalogFile,
      target,
    );
    if (candidates.length === 0) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: inventoryUnavailable ? 'inventory-unavailable' : 'target-unavailable',
      });
    }
    if (candidates.length > 1) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'ambiguous-target',
      });
    }
    const candidate = candidates[0];
    if (!candidate) {
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'unavailable',
        reason: 'target-unavailable',
      });
    }
    return withRuntimeManifestRegistryLock(candidate.deployment.runtimeRoot, async () => {
      const inventory = await readActiveRuntimeManifestInventoryUnderLease(
        candidate.deployment.runtimeRoot,
      );
      if (inventory.status !== 'ok') {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'unavailable',
          reason: 'inventory-unavailable',
        });
      }
      const active = inventory.deployments.find(
        (entry) =>
          canonicalJson(entry.manifest.identity) ===
          canonicalJson(candidate.deployment.identity),
      );
      const declaration = active?.manifest.targets.find(
        (entry) => entry.id === candidate.identity.targetId,
      );
      if (!active || !declaration) {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'gap',
          reason: 'identity-changed',
        });
      }
      const logSource = operatorLogSource(declaration);
      if (!logSource) {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'unavailable',
          reason: 'unsupported-contract',
        });
      }
      const lockedCatalog = await readHostAppsCatalog(catalogFile);
      if (catalogDigest(lockedCatalog) !== catalogDigest(catalog)) {
        return HostAppsLogSliceSchema.parse({
          schema: 'host-apps-log-slice/v1',
          status: 'unavailable',
          reason: 'catalog-changed',
        });
      }
      options.onSource?.(
        followedSource(logSource, candidate.deployment.runtimeRoot, catalogFile),
      );
      const sourceSha256 = canonicalDigest(logSource);
      let backend: HostAppsLogCursorState['backend'] | undefined;
      if (cursor) {
        const resumed = await logCursorStore.read(cursor, options);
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
          canonicalJson(resumed.state.identity) !== canonicalJson(candidate.identity) ||
          resumed.state.releaseSha !== active.manifest.releaseSha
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
      const driverOptions: HostAppsLogQueryOptions = {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(sinceInstant !== null ? { since: sinceInstant.toISOString() } : {}),
        ...(match !== undefined ? { match } : {}),
      };
      if (logSource.kind === 'journal') {
        const journalCursor =
          backend?.kind === 'journal' ? (backend.cursor ?? undefined) : undefined;
        const observed = await driver.journal(
          logSource.unit,
          boundedLines,
          journalCursor,
          logSource.namespace,
          driverOptions,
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
      } else {
        const file = await readHostAppsFileLog({
          root: path.join(candidate.deployment.runtimeRoot, 'state'),
          relativePath: logSource.relativePath,
          lines: boundedLines,
          cursor: backend?.kind === 'file' ? backend : undefined,
          ...(sinceInstant !== null ? { sinceMs: sinceInstant.getTime() } : {}),
          ...(match !== undefined ? { match } : {}),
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
      const nextCursor = await logCursorStore.issue(
        {
          identity: candidate.identity,
          releaseSha: active.manifest.releaseSha,
          sourceSha256,
          backend: sourceResult.backend,
        },
        options,
      );
      const unit =
        logSource.kind === 'journal'
          ? logSource.unit
          : declaration.kind === 'systemd'
            ? declaration.unit
            : null;
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'ok',
        identity: candidate.identity,
        target: selector(candidate.identity),
        unit,
        releaseSha: active.manifest.releaseSha,
        catalogRevision: catalog.revision,
        lines: sourceResult.lines,
        entries: sourceResult.entries,
        byteLength,
        cursor: nextCursor,
      });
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
