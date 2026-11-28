import path from 'node:path';
import { canonicalDigest, canonicalJson } from '../../../src/index.ts';
import type { ProductionRuntimeTarget } from '../contract/runtime-manifest.ts';
import {
  createActiveRuntimeManifestInventoryReader,
  readActiveRuntimeManifestInventoryUnderLease,
} from '../read-only/active-runtime-manifest-inventory.ts';
import { withRuntimeManifestRegistryLock } from '../runtime/manifest-registry.ts';
import { readHostAppsCatalog } from './catalog.ts';
import type { HostAppIdentity } from './contract.ts';
import { type HostAppsLogSlice, HostAppsLogSliceSchema } from './contract-events.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import type {
  createHostAppsLogCursorStore,
  HostAppsLogCursorState,
} from './log-cursors.ts';
import { readHostAppsFileLog } from './log-file-reader.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import { catalogDigest, selector } from './row-projection.ts';

/**
 * Where one target's output actually is, or nothing when this node cannot say.
 *
 * A materialized manifest names the source: for a unit or a PM2 app this engine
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

/** Reads bounded, cursor-resumable log slices of the one target a selector names. */
export function createHostAppsLogReader(config: {
  catalogFile: string;
  logCursorStore: ReturnType<typeof createHostAppsLogCursorStore>;
  driver: HostAppsDriver;
}) {
  const { catalogFile, logCursorStore, driver } = config;

  async function logSlice(
    target: string,
    lines = 100,
    cursor?: string,
    options: HostAppsReadOptions = {},
  ): Promise<HostAppsLogSlice> {
    options.signal?.throwIfAborted();
    const boundedLines = Math.min(Math.max(lines, 1), 1_000);
    const catalog = await readHostAppsCatalog(catalogFile);
    const candidates: Array<{
      deployment: (typeof catalog.deployments)[number];
      identity: HostAppIdentity;
      releaseSha: string;
      declaration: ProductionRuntimeTarget;
    }> = [];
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
        if (
          declaration.kind === 'docker' ||
          declaration.kind === 'static' ||
          !declaration.operator
        )
          continue;
        const identity = { ...deployment.identity, targetId: declaration.id };
        if (
          selector(identity) === target ||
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
        | { status: 'ok'; lines: string[]; backend: HostAppsLogCursorState['backend'] }
        | {
            status: 'gap';
            reason: 'source-rotated' | 'source-truncated' | 'journal-cursor-lost';
          }
        | { status: 'unavailable' };
      if (logSource.kind === 'journal') {
        const observed = await driver.journal(
          logSource.unit,
          boundedLines,
          backend?.kind === 'journal' ? backend.cursor : undefined,
          logSource.namespace,
          options,
        );
        sourceResult =
          observed.status === 'ok'
            ? {
                status: 'ok',
                lines: observed.lines,
                backend: { kind: 'journal', cursor: observed.cursor },
              }
            : observed.status === 'gap'
              ? { status: 'gap', reason: 'journal-cursor-lost' }
              : { status: 'unavailable' };
      } else {
        const file = await readHostAppsFileLog({
          root: path.join(candidate.deployment.runtimeRoot, 'state'),
          relativePath: logSource.relativePath,
          lines: boundedLines,
          cursor: backend?.kind === 'file' ? backend : undefined,
          options,
        });
        sourceResult =
          file.status === 'ok'
            ? {
                status: 'ok',
                lines: file.lines,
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
      return HostAppsLogSliceSchema.parse({
        schema: 'host-apps-log-slice/v1',
        status: 'ok',
        identity: candidate.identity,
        releaseSha: active.manifest.releaseSha,
        catalogRevision: catalog.revision,
        lines: sourceResult.lines,
        byteLength,
        cursor: nextCursor,
      });
    });
  }

  async function logs(target: string, lines = 100): Promise<string[]> {
    const result = await logSlice(target, lines);
    return result.status === 'ok' ? result.lines : [];
  }

  return { logSlice, logs };
}
