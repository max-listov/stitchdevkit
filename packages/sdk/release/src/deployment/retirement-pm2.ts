import path from 'node:path';
import { canonicalJson } from '../../../src/index.ts';
import { readAuthenticatedPm2PredecessorBinding } from '../adapters/pm2-predecessor-binding.ts';
import {
  checkGenerationWireServices,
  withdrawGenerationWireServices,
} from '../adapters/pm2-wire-services.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import {
  processBindingForTarget,
  readProcessBindings,
} from '../host-apps/binding-projection.ts';
import { readHostAppsCatalog, withHostAppsCatalogLock } from '../host-apps/catalog.ts';
import { pm2CommandEnvironment } from '../host-apps/pm2/inventory.ts';
import { type Pm2HostProcess, samePm2HostInstance } from '../host-apps/pm2/process.ts';
import {
  canControlPm2Process,
  pm2ProcessScope,
  samePm2ProcessScope,
} from '../host-apps/pm2/scope.ts';
import type { Pm2InventoryReader } from '../host-apps/pm2/scoped-inventory.ts';
import type { GenerationWireServiceDriver } from '../node/service/generation-driver.ts';
import {
  type GenerationWireService,
  resolveGenerationWireServices,
} from '../node/service/wire-service-generation.ts';
import { readActiveRuntimeManifestInventoryUnderLease } from '../read-only/active-runtime-manifest-inventory.ts';
import { withRuntimeManifestRegistryLock } from '../runtime/manifest-registry.ts';

/** Catalog and verified active artifacts authorize the binding; the manager authorizes its instance. */
export async function retireScopedPm2Processes(input: {
  identity: ReleaseObservationIdentity;
  catalogFile: string;
  runtimeRoot: string;
  command: string;
  capture: StageCapture;
  inventory: Pm2InventoryReader;
  nodeProfileFile?: string;
  wireServiceDriver?: GenerationWireServiceDriver;
}) {
  const fail = (reason: string): never => {
    throw new Error(`deployment-retire-stop-${reason}`);
  };
  const read = async () => {
    const inventory = await input.inventory();
    if (inventory.status !== 'ok' || inventory.rejected.length > 0)
      return fail('inventory-unavailable');
    return inventory.processes;
  };
  await withRuntimeManifestRegistryLock(input.runtimeRoot, async () => {
    const activeRead = await readActiveRuntimeManifestInventoryUnderLease(
      input.runtimeRoot,
    );
    if (activeRead.status !== 'ok') return fail('binding-unproven');
    const active = activeRead.deployments.find(
      (entry) => canonicalJson(entry.manifest.identity) === canonicalJson(input.identity),
    );
    const bindings = active
      ? await readProcessBindings({
          runtimeRoot: input.runtimeRoot,
          activeReleaseSha: active.manifest.releaseSha,
        })
      : null;
    await withHostAppsCatalogLock(input.catalogFile, async () => {
      const catalog = await readHostAppsCatalog(input.catalogFile);
      const deployment = catalog.deployments.find(
        (entry) => canonicalJson(entry.identity) === canonicalJson(input.identity),
      );
      if (!deployment || deployment.runtimeRoot !== input.runtimeRoot)
        return fail('stale-catalog');
      const before = await read();
      const selected: Array<{
        process: Pm2HostProcess | null;
        name: string;
        sha: string;
        root: string;
        wire: GenerationWireService[];
      }> = [];
      for (const target of deployment.targets) {
        if (target.kind !== 'pm2') continue;
        const named = before.filter((process) => process.name === target.processName);
        const declared = active?.manifest.targets.find((entry) => entry.id === target.id);
        if (!declared || canonicalJson(declared) !== canonicalJson(target))
          return fail('binding-unproven');
        const binding = processBindingForTarget({ bindings, target: declared });
        if (!binding) return fail('binding-unproven');
        const saved = bindings?.[target.processName] ?? bindings?.[target.id];
        const generation = saved?.runtimeGeneration;
        const wire =
          generation?.process.wireServices?.length && saved
            ? await resolveGenerationWireServices(
                generation,
                await readAuthenticatedPm2PredecessorBinding(
                  target.processName,
                  generation,
                ),
                path.join(input.runtimeRoot, 'state'),
              )
            : [];
        if (named.length === 0) {
          if (!wire.length) continue;
          selected.push({
            process: null,
            name: target.processName,
            sha: binding.releaseSha,
            root: binding.releaseRoot,
            wire,
          });
          continue;
        }
        const matches = named.filter(
          (process) =>
            process.pm2_env.DEVKIT_RELEASE_SHA === binding.releaseSha &&
            process.pm2_env.DEVKIT_RELEASE_ROOT === binding.releaseRoot,
        );
        if (matches.length !== 1)
          return fail(matches.length === 0 ? 'binding-changed' : 'ambiguous-target');
        const [process] = matches;
        if (!process || !canControlPm2Process(process)) return fail('scope-unproven');
        selected.push({
          process,
          name: target.processName,
          sha: binding.releaseSha,
          root: binding.releaseRoot,
          wire,
        });
      }
      for (const target of selected) {
        await checkGenerationWireServices(
          { nodeProfileFile: input.nodeProfileFile },
          target.wire,
          input.wireServiceDriver,
        );
        const fenced = await read();
        if (target.process === null) {
          if (fenced.some((process) => process.name === target.name))
            return fail('instance-changed');
          await withdrawGenerationWireServices(
            { nodeProfileFile: input.nodeProfileFile },
            target.wire,
            input.wireServiceDriver,
          );
          continue;
        }
        const prior = target.process;
        const matches = fenced.filter(
          (process) =>
            samePm2ProcessScope(prior, process) && process.name === target.name,
        );
        const [current] = matches;
        if (
          matches.length !== 1 ||
          !current ||
          !samePm2HostInstance(target.process, current) ||
          current.pm2_env.DEVKIT_RELEASE_SHA !== target.sha ||
          current.pm2_env.DEVKIT_RELEASE_ROOT !== target.root
        )
          return fail('instance-changed');
        const catalogNow = await readHostAppsCatalog(input.catalogFile);
        const manifestNow = await readActiveRuntimeManifestInventoryUnderLease(
          input.runtimeRoot,
        );
        if (
          canonicalJson(catalogNow) !== canonicalJson(catalog) ||
          manifestNow.status !== 'ok' ||
          manifestNow.revisionSha256 !== activeRead.revisionSha256
        )
          return fail('stale-catalog');
        const outcome = await input.capture({
          command: input.command,
          args: ['delete', String(current.pm_id)],
          cwd: '/',
          ...pm2CommandEnvironment(input.command, pm2ProcessScope(current)),
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        });
        if (outcome.exitCode !== 0) return fail('refused');
        const after = await read();
        if (
          after.some(
            (process) =>
              samePm2ProcessScope(current, process) &&
              (process.pm_id === current.pm_id || process.name === target.name),
          )
        )
          return fail('unverified');
        await withdrawGenerationWireServices(
          { nodeProfileFile: input.nodeProfileFile },
          target.wire,
          input.wireServiceDriver,
        );
      }
    });
  });
}
