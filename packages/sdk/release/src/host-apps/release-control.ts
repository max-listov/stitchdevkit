import path from 'node:path';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { createActiveRuntimeManifestInventoryReader } from '../read-only/active-runtime-manifest-inventory.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from './catalog.ts';
import type { HostAppRow, HostAppsSnapshot } from './contract.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import {
  clearOperatorStoppedTarget,
  markOperatorStoppedTarget,
} from './operator-stopped.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import type { createHostAppsReadiness } from './readiness.ts';
import { matchingRows } from './row-projection.ts';

/** Result returned when stopping or starting one catalog release target. */
export type HostAppsReleaseControlResult =
  | {
      readonly status: 'stopped' | 'started';
      readonly selector: string;
      readonly unit: string;
    }
  | {
      readonly status:
        | 'not-found'
        | 'ambiguous-target'
        | 'unsupported-contract'
        | 'not-ready'
        | 'failed';
      readonly selector?: string;
      readonly detail?: string;
    };

/** Build catalog release `stopTarget` and `startTarget` handlers for `createHostAppsOperator`. */
export function createHostAppsReleaseController(config: {
  readonly catalogFile: string;
  readonly driver: HostAppsDriver;
  readonly now: () => Date;
  readonly snapshot: (options?: HostAppsReadOptions) => Promise<HostAppsSnapshot>;
  readonly waitForReadiness: ReturnType<
    typeof createHostAppsReadiness
  >['waitForReadiness'];
}) {
  const stateRoot = path.dirname(config.catalogFile);

  async function resolveReleaseRow(
    target: string,
    options?: HostAppsReadOptions,
  ): Promise<
    | { readonly ok: true; readonly row: HostAppRow }
    | { readonly ok: false; readonly result: HostAppsReleaseControlResult }
  > {
    const snap = await config.snapshot(options);
    const matches = matchingRows(snap.rows, target);
    if (matches.length === 0) return { ok: false, result: { status: 'not-found' } };
    if (matches.length > 1) return { ok: false, result: { status: 'ambiguous-target' } };
    const row = matches[0];
    if (
      row?.management !== 'release' ||
      row.unit === null ||
      row.contract !== 'operator-v1'
    ) {
      return {
        ok: false,
        result: {
          status: 'unsupported-contract',
          ...(row ? { selector: row.selector } : {}),
        },
      };
    }
    if (row.schedule !== undefined) {
      return {
        ok: false,
        result: { status: 'unsupported-contract', selector: row.selector },
      };
    }
    return { ok: true, row };
  }

  async function stopTarget(
    target: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsReleaseControlResult> {
    const resolved = await resolveReleaseRow(target, options);
    if (!resolved.ok) return resolved.result;
    const { row } = resolved;
    const unit = row.unit;
    if (unit === null) {
      return { status: 'unsupported-contract', selector: row.selector };
    }
    if (!config.driver.stop) {
      return {
        status: 'unsupported-contract',
        selector: row.selector,
        detail: 'host driver does not support stopping systemd units',
      };
    }
    return await withHostAppsCatalogLock(config.catalogFile, async () => {
      await markOperatorStoppedTarget({
        stateRoot,
        identity: row.identity,
        unit,
        releaseSha: row.releaseSha,
        now: config.now,
      });
      try {
        await config.driver.stop?.(unit, options);
      } catch (error) {
        // tolerates: rollback of operator-stopped marker is best-effort so the original stop error is never masked.
        await clearOperatorStoppedTarget({ stateRoot, identity: row.identity }).catch(
          () => {},
        );
        return {
          status: 'failed',
          selector: row.selector,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      return { status: 'stopped', selector: row.selector, unit };
    });
  }

  async function startTarget(
    target: string,
    options?: HostAppsReadOptions,
  ): Promise<HostAppsReleaseControlResult> {
    const resolved = await resolveReleaseRow(target, options);
    if (!resolved.ok) return resolved.result;
    const { row } = resolved;
    const unit = row.unit;
    if (unit === null) {
      return { status: 'unsupported-contract', selector: row.selector };
    }
    return await withHostAppsCatalogLock(config.catalogFile, async () => {
      const catalog = await readHostAppsCatalog(config.catalogFile);
      const deploymentKey = canonicalJson({
        schemaVersion: row.identity.schemaVersion,
        projectId: row.identity.projectId,
        deploymentId: row.identity.deploymentId,
        environment: row.identity.environment,
      });
      const deployment = catalog.deployments.find(
        (entry) => canonicalJson(entry.identity) === deploymentKey,
      );
      if (!deployment) return { status: 'not-found', selector: row.selector };
      const inventory = await createActiveRuntimeManifestInventoryReader({
        runtimeRoot: deployment.runtimeRoot,
      })();
      if (inventory.status !== 'ok') {
        return {
          status: 'failed',
          selector: row.selector,
          detail: `runtime inventory unreadable (${inventory.status})`,
        };
      }
      const active = inventory.deployments.find(
        (entry) => canonicalJson(entry.manifest.identity) === deploymentKey,
      );
      const manifestTarget = active?.manifest.targets.find(
        (entry) => entry.id === row.identity.targetId,
      );
      if (
        !active ||
        manifestTarget?.kind !== 'systemd' ||
        manifestTarget.lifecycle !== 'continuous' ||
        !manifestTarget.operator?.boot
      ) {
        return { status: 'unsupported-contract', selector: row.selector };
      }
      await clearOperatorStoppedTarget({ stateRoot, identity: row.identity });
      const markedAt = config.now().toISOString();
      try {
        await config.driver.start(unit);
      } catch (error) {
        return {
          status: 'failed',
          selector: row.selector,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      const passport = active.manifest.managedApplicationRuntime;
      const applicationState =
        passport && passport.declaration.runtime.targetId === row.identity.targetId
          ? {
              runtimeRoot: deployment.runtimeRoot,
              passport,
              requireFreshState: true,
              markedAt,
            }
          : undefined;
      const verdict = await config.waitForReadiness(
        manifestTarget.operator.boot.probe,
        {
          unit,
          ...(applicationState ? { applicationState } : {}),
        },
        options,
      );
      if (verdict.outcome !== 'ready') {
        return {
          status: verdict.outcome === 'readiness-timeout' ? 'not-ready' : 'failed',
          selector: row.selector,
          detail: verdict.outcome,
        };
      }
      return { status: 'started', selector: row.selector, unit };
    });
  }

  return { stopTarget, startTarget };
}
