import { rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import {
  readHostAppsCatalog,
  unregisterHostAppsDeployment,
} from '../host-apps/catalog.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import {
  createPm2InventoryReader,
  type Pm2InventoryReader,
} from '../host-apps/pm2/scoped-inventory.ts';
import { hostAppsAdapters, readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { retireNodeReleaseObservationSource } from '../node/observation/source-retirement.ts';
import {
  createDefaultNginxFragmentDriver,
  type NginxFragmentDriver,
} from '../node/route/driver.ts';
import { retireInstalledRoutes } from '../node/route/retirement.ts';
import type { GenerationWireServiceDriver } from '../node/service/generation-driver.ts';
import type { DeploymentRetirementDriver } from './retirement.ts';
import {
  preflightRetiredDeploymentData,
  removeRetiredDeploymentData,
} from './retirement-data.ts';
import { retireScopedPm2Processes } from './retirement-pm2.ts';

/**
 * The half that made the command a claim.
 *
 * `retireDeployment` had the fixed order, the durable checkpoint and the refusal
 * to be reachable from cleanup — and took a driver nobody built. The installed
 * binary could not construct one, so it had no entry point, so the command that
 * the release notes called "something an operator can run" did nothing at all
 * when run. This is the driver, composed from the node's own profile and
 * catalog.
 *
 * Every step is idempotent and every step is a question the node can answer
 * about itself: which adapter supervises this deployment, which units it owns,
 * which fragment belongs to it. Nothing here takes a path, a unit or a command
 * from the caller.
 */
interface InstalledRetirementDriverInput {
  profileFile?: string;
  catalogFile?: string;
  stateRoot?: string;
  capture?: StageCapture;
  pm2Inventory?: Pm2InventoryReader;
  wireServiceDriver?: GenerationWireServiceDriver;
  nginx?: NginxFragmentDriver;
  /** Where the node's nginx fragments live; absent means the profile's own root. */
  includeRoot?: string | null;
}

async function catalogDeployment(
  catalogFile: string,
  identity: ReleaseObservationIdentity,
) {
  const catalog = await readHostAppsCatalog(catalogFile);
  return catalog.deployments.find(
    (entry) =>
      entry.identity.projectId === identity.projectId &&
      entry.identity.deploymentId === identity.deploymentId &&
      entry.identity.environment === identity.environment,
  );
}

export async function createInstalledDeploymentRetirementDriver(
  input: InstalledRetirementDriverInput = {},
): Promise<DeploymentRetirementDriver> {
  const profileFile = await resolveHostAppsProfileFile(input);
  const profile = await readHostAppsProfile({ profileFile });
  const stateRoot = input.stateRoot ?? profile.stateRoot;
  const catalogFile = input.catalogFile ?? path.join(stateRoot, 'catalog.json');
  const observationStateRoot = nodeObservationStateRootForContext({
    stateRoot,
    profileFile,
  });
  const capture: StageCapture = input.capture ?? runStageCommand;
  const adapters = hostAppsAdapters(profile);
  const pm2Inventory =
    input.pm2Inventory ??
    createPm2InventoryReader({
      ...(input.capture ? { capture: input.capture } : {}),
      ...(profile.pm2Command ? { pm2Command: profile.pm2Command } : {}),
      ...(profile.observedScopes?.pm2 ? { scopes: profile.observedScopes.pm2 } : {}),
    });
  const includeRoot =
    input.includeRoot === undefined
      ? (profile.routes?.includeRoot ?? null)
      : input.includeRoot;
  const capturedCatalogRoots = new Map<string, string>();

  return {
    /**
     * Traffic first. A node that owns no part of the nginx tree owns no route to
     * remove, and that is a complete answer rather than a silent skip.
     */
    async removeRoute(identity) {
      if (!includeRoot) return;
      await retireInstalledRoutes({
        identity,
        stateRoot,
        includeRoot,
        domainPolicies: profile.routes?.domainPolicies ?? [],
        driver:
          input.nginx ??
          createDefaultNginxFragmentDriver(profile.routes?.executable ?? 'nginx'),
      });
    },

    /**
     * Stop it under whichever adapter supervises it. PM2 names the process,
     * systemd names the unit, and both come from the catalog rather than from
     * the caller.
     */
    async stopProcesses(identity) {
      const deployment = await catalogDeployment(catalogFile, identity);
      if (!deployment) return;
      const pm2Target = deployment.targets.find((target) => target.kind === 'pm2');
      if (pm2Target) {
        if (!adapters.includes('pm2'))
          throw new Error(
            `deployment-retire-stop-unsupported: ${pm2Target.processName} is supervised by PM2 and this node has no pm2 adapter`,
          );
        await retireScopedPm2Processes({
          identity,
          catalogFile,
          runtimeRoot: deployment.runtimeRoot,
          command: profile.pm2Command ?? 'pm2',
          capture,
          inventory: pm2Inventory,
          nodeProfileFile: profileFile,
          ...(input.wireServiceDriver
            ? { wireServiceDriver: input.wireServiceDriver }
            : {}),
        });
      }
      for (const target of deployment.targets) {
        if (target.kind === 'pm2') continue;
        if (target.kind === 'static') continue;
        if (target.kind === 'systemd') {
          const loadState = await capture({
            command: 'systemctl',
            args: ['show', target.unit, '--property=LoadState', '--value'],
            cwd: '/',
            pathPolicy: 'bounded-system',
            descendants: 'terminate-after-leader',
            timeoutMs: STAGE_QUERY_TIMEOUT_MS,
            output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
          });
          if (loadState.exitCode === 0 && loadState.stdout.trim() === 'not-found') {
            continue;
          }
          const outcome = await capture({
            command: 'systemctl',
            args: ['stop', target.unit],
            cwd: '/',
            pathPolicy: 'bounded-system',
            descendants: 'terminate-after-leader',
            timeoutMs: STAGE_QUERY_TIMEOUT_MS,
            output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
          });
          // The unit was seen loaded a moment ago, so a refused stop is a real refusal.
          if (outcome.exitCode !== 0) {
            throw new Error(
              `deployment-retire-stop-refused: systemctl stop ${target.unit} exited ${outcome.exitCode}`,
            );
          }
          /* The same barrier: the unit's own state, read after the stop, says it stopped. */
          const state = await capture({
            command: 'systemctl',
            args: ['show', target.unit, '--property=ActiveState', '--value'],
            cwd: '/',
            pathPolicy: 'bounded-system',
            descendants: 'terminate-after-leader',
            timeoutMs: STAGE_QUERY_TIMEOUT_MS,
            output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
          });
          const active = state.stdout.trim();
          if (state.exitCode !== 0 || (active !== 'inactive' && active !== 'failed'))
            throw new Error(
              `deployment-retire-stop-unverified: ${target.unit} is ${active || 'unreadable'} after stop`,
            );
          continue;
        }
        /*
         * A container target is declarable and this node does not supervise one.
         * Refusing by name beats stopping nothing and reporting success: the
         * record then says which step could not be completed, and by whom.
         */
        throw new Error(
          `deployment-retire-stop-unsupported: ${target.kind} target ${target.id} is not supervised by this node`,
        );
      }
    },

    /** Only units the catalog says this node owns; a neighbour's unit is not ours. */
    async removeUnits(identity) {
      const deployment = await catalogDeployment(catalogFile, identity);
      if (!deployment) return;
      for (const owned of deployment.ownedSystemdTargets) {
        await capture({
          command: 'systemctl',
          args: ['disable', owned.unit],
          cwd: '/',
          pathPolicy: 'bounded-system',
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
        await rm(path.join('/etc/systemd/system', owned.unit), { force: true });
        await rm(path.join('/etc/systemd/system', `${owned.unit}.d`), {
          recursive: true,
          force: true,
        });
      }
      if (deployment.ownedSystemdTargets.length > 0) {
        await capture({
          command: 'systemctl',
          args: ['daemon-reload'],
          cwd: '/',
          pathPolicy: 'bounded-system',
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
      }
    },

    async unregister(identity, captureUnregistered) {
      const key = canonicalJson(identity);
      const outcome = await unregisterHostAppsDeployment({ catalogFile, identity });
      if (outcome.removed && outcome.removedRuntimeRoot !== null) {
        capturedCatalogRoots.set(key, outcome.removedRuntimeRoot);
      } else {
        capturedCatalogRoots.delete(key);
      }
      const captured = outcome.removed
        ? {
            releaseSha: outcome.removedReleaseSha,
            runtimeRoot: outcome.removedRuntimeRoot,
          }
        : undefined;
      if (captured) captureUnregistered?.(captured);
      await retireNodeReleaseObservationSource({
        catalogFile,
        stateRoot: observationStateRoot,
        identity,
      });
    },

    async preflightRemoveData(identity) {
      await preflightRetiredDeploymentData({
        stateRoot,
        catalogFile,
        profileFile,
        observationStateRoot,
        identity,
      });
    },

    async removeData(identity) {
      const key = canonicalJson(identity);
      const capturedCatalogRoot = capturedCatalogRoots.get(key);
      try {
        await removeRetiredDeploymentData({
          stateRoot,
          catalogFile,
          profileFile,
          observationStateRoot,
          identity,
          capturedCatalogRoot,
        });
      } finally {
        capturedCatalogRoots.delete(key);
      }
    },
  };
}
