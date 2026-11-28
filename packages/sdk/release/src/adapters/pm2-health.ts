import { realpath } from 'node:fs/promises';
import type { ReleaseProcessSupervisor } from '../contract/adapters.ts';
import { getReleaseProcesses } from '../contract/project.ts';
import {
  createGenerationWireServiceDriver,
  type GenerationWireServiceDriver,
} from '../node/service/generation-driver.ts';
import { generationWireServices } from '../node/service/wire-service-generation.ts';
import { sameInstance } from '../process/process-binding.ts';
import { isCanonicalPm2App } from './pm2-definition.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { pm2Entry } from './pm2-launch.ts';
import {
  assertSnapshotBinding,
  belongsToReleaseRoot,
  errorLogTail,
} from './process-binding-assertions.ts';

/** A fresh recovery baseline is compared exactly; historical skipped instances retain their guard. */
export async function assertHealthyPm2(
  context: Parameters<ReleaseProcessSupervisor['assertHealthy']>[0],
  input: Parameters<ReleaseProcessSupervisor['assertHealthy']>[1],
  supplied?: GenerationWireServiceDriver,
) {
  const firstApps = await readApps(context.project);
  const first = await snapshots(context, firstApps);
  for (const process of getReleaseProcesses(context.project).filter(
    (one) => input.evidence.bindings[one.name] !== undefined,
  )) {
    const name = process.name;
    const binding = input.evidence.bindings[name];
    if (!binding) throw new Error(`Process binding is missing: ${name}`);
    if (first[name]?.status !== 'online') {
      const tail = await errorLogTail(context, name);
      if (tail !== null)
        throw new Error(
          `Process is not healthy: ${name} observed ${first[name]?.status ?? 'no snapshot'}, expected online; its error log ends:\n${tail}`,
        );
    }
    assertSnapshotBinding(name, first[name], binding);
    if (input.expectedSnapshots || input.evidence.actions[name] === 'skip') {
      const activated = input.expectedSnapshots
        ? input.expectedSnapshots[name]
        : input.evidence.after[name];
      const current = first[name];
      if (!activated || !current || !sameInstance(activated, current)) {
        throw new Error(`Skipped process restarted after activation: ${name}`);
      }
    }
    const app = firstApps.find((candidate) => candidate.name === name);
    if (!app || !isCanonicalPm2App(context, app, binding)) {
      throw new Error(`Process has non-canonical runtime binding: ${name}`);
    }
    const cwd = await realpath(app.pm2_env.pm_cwd);
    const executable = await realpath(
      pm2Entry(app.pm2_env, first[name]?.runtimeGeneration?.boot),
    );
    if (!belongsToReleaseRoot(cwd, binding.releaseRoot)) {
      throw new Error(`Process cwd is outside its binding: ${name}`);
    }
    if (!belongsToReleaseRoot(executable, binding.releaseRoot)) {
      throw new Error(`Process executable is outside its binding: ${name}`);
    }
    for (const wire of await generationWireServices(context, name, binding))
      await (supplied ?? createGenerationWireServiceDriver(context)).assertPublished(
        wire,
      );
  }
  const stabilityWindowMs = 1_000;
  const pollIntervalMs = 250;
  const deadline = Date.now() + stabilityWindowMs;
  while (Date.now() < deadline) {
    await Bun.sleep(Math.min(pollIntervalMs, deadline - Date.now()));
    const current = await snapshots(context, await readApps(context.project));
    for (const process of getReleaseProcesses(context.project).filter(
      (one) => input.evidence.bindings[one.name] !== undefined,
    )) {
      const before = first[process.name];
      const after = current[process.name];
      if (!before || !after || !sameInstance(before, after)) {
        throw new Error(`Process restart loop detected: ${process.name}`);
      }
    }
  }
}
