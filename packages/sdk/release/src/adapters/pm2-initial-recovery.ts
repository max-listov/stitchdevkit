import path from 'node:path';
import { canonicalDigest, writeFileExactMode } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { hashOutputTreesVerbatim } from '../engine/candidate.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { readProcessBindings } from '../host-apps/binding-projection.ts';
import type { GenerationWireServiceDriver } from '../node/service/generation-driver.ts';
import { generationWireServices } from '../node/service/wire-service-generation.ts';
import { pm2CliEnvironment } from '../supervisor/pm2-home.ts';
import { savePm2Dump } from '../supervisor/pm2-save.ts';
import { isEngineBoundPm2App } from './pm2-definition.ts';
import { readPm2Environment } from './pm2-environment.ts';
import { assertInitialArtifacts } from './pm2-initial-artifacts.ts';
import { checkpoint, checkpointPath, persist } from './pm2-initial-checkpoint.ts';
import type { InitialPm2Checkpoint } from './pm2-initial-contract.ts';
import { verifyInitialState } from './pm2-initial-state.ts';
import { readApps, snapshots } from './pm2-inspection.ts';
import { readAuthenticatedPm2PredecessorBinding } from './pm2-predecessor-binding.ts';
import { Pm2StopRowSchema, stopInstanceDigest } from './pm2-stop-instance.ts';
import {
  checkGenerationWireServices,
  snapshotWireServices,
  withdrawGenerationWireServices,
} from './pm2-wire-services.ts';

function assertRestored(
  expected: InitialPm2Checkpoint['processes'][number],
  apps: Awaited<ReturnType<typeof readApps>>,
) {
  const app = apps.find((entry) => entry.name === expected.name);
  if (
    !app ||
    isEngineBoundPm2App(app) ||
    app.pid <= 0 ||
    app.pm2_env.status !== 'online' ||
    app.pm2_env.pm_cwd !== expected.configuration.cwd ||
    app.pm2_env.pm_exec_path !== expected.configuration.script ||
    app.pm2_env.exec_interpreter !== expected.configuration.interpreter
  ) {
    throw new Error(`Initial PM2 recovery readback failed: ${expected.name}`);
  }
  const env = readPm2Environment(app.pm2_env.env);
  if (
    Object.entries(expected.configuration.env).some(
      ([name, value]) => env[name] !== value,
    ) ||
    Object.keys(expected.statePaths).some(
      (name) => env[name] !== expected.configuration.env[name],
    )
  )
    throw new Error('Initial PM2 recovery environment differs');
  for (const key of [
    'args',
    'node_args',
    'exec_mode',
    'time',
    'log_date_format',
    'log_type',
    'pm_out_log_path',
    'pm_err_log_path',
    'pm_log_path',
  ]) {
    if (
      canonicalDigest({ value: app.pm2_env[key] ?? null }) !==
      canonicalDigest({ value: expected.configuration[key] ?? null })
    )
      throw new Error(`Initial PM2 recovery configuration differs: ${key}`);
  }
  expected.pid = app.pid;
  expected.startedAt = app.pm2_env.pm_uptime;
}

export async function recoverInitialPm2(
  context: ReleaseProcessContext,
  wireServiceDriver?: GenerationWireServiceDriver,
): Promise<boolean> {
  const saved = await checkpoint(context);
  if (!saved) return false;
  if (saved.sha !== context.sha)
    throw new Error('Initial PM2 checkpoint identity differs');
  for (const process of saved.processes) {
    await assertInitialArtifacts(process.root, Object.keys(process.artifacts));
    if (
      canonicalDigest(
        await hashOutputTreesVerbatim(process.root, Object.keys(process.artifacts)),
      ) !== canonicalDigest(process.artifacts)
    ) {
      throw new Error(`Initial PM2 predecessor artifact changed: ${process.name}`);
    }
    await verifyInitialState(process);
  }
  const current = await readApps(context.project);
  for (const app of current) {
    const original = saved.processes.find((entry) => entry.name === app.name);
    if (isEngineBoundPm2App(app)) {
      if (app.pm2_env.DEVKIT_RELEASE_SHA !== context.sha)
        throw new Error('Initial recovery refuses a different managed generation');
    } else if (
      !original ||
      app.pid !== original.pid ||
      app.pm2_env.pm_uptime !== original.startedAt
    ) {
      throw new Error('Initial recovery refuses a changed unbound process');
    }
  }
  const untouched = new Set(
    current.filter((app) => !isEngineBoundPm2App(app)).map((app) => app.name),
  );
  const changed = current.filter(isEngineBoundPm2App).map((app) => app.name);
  const wire = await snapshotWireServices(
    context,
    await snapshots(context, current),
    changed,
  );
  // A previous recovery may have deleted the row before completing withdrawal.
  const bindings = context.project.processes.some(
    (process) => process.wireServices?.length,
  )
    ? await readProcessBindings({
        runtimeRoot: path.dirname(context.stateRoot),
        activeReleaseSha: context.sha,
      })
    : null;
  for (const process of saved.processes) {
    const binding = bindings?.[process.name];
    if (
      binding?.runtimeGeneration?.process.wireServices?.length &&
      !changed.includes(process.name)
    ) {
      await readAuthenticatedPm2PredecessorBinding(
        process.name,
        binding.runtimeGeneration,
      );
      wire.push(...(await generationWireServices(context, process.name, binding)));
    }
  }
  await checkGenerationWireServices(context, wire, wireServiceDriver);
  await withdrawGenerationWireServices(context, wire, wireServiceDriver);
  if (wire.length) {
    const fresh = await readApps(context.project);
    for (const name of changed) {
      const before = Pm2StopRowSchema.parse(current.find((app) => app.name === name));
      const after = Pm2StopRowSchema.parse(fresh.find((app) => app.name === name));
      if (
        before.pid !== after.pid ||
        stopInstanceDigest(before) !== stopInstanceDigest(after)
      )
        throw new Error(`initial-pm2-recovery-instance-changed: ${name}`);
    }
  }
  if (changed.length)
    await runStageCommand({
      command: 'pm2',
      args: [
        'delete',
        ...changed.map((name) =>
          wire.length
            ? String(
                Pm2StopRowSchema.parse(current.find((app) => app.name === name)).pm_id,
              )
            : name,
        ),
      ],
      cwd: context.stateRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
  const restore = saved.processes.filter((entry) => !untouched.has(entry.name));
  for (const expected of restore) {
    const config = path.join(path.dirname(checkpointPath(context)), 'restore.json');
    await writeFileExactMode(config, JSON.stringify({ apps: [expected.configuration] }), {
      mode: 0o600,
    });
    const outcome = await runStageCommand({
      command: 'pm2',
      args: ['start', config],
      cwd: context.stateRoot,
      env: pm2CliEnvironment(),
      envPolicy: 'captured',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    }).then(
      () => null,
      (error: unknown) => error,
    );
    assertRestored(expected, await readApps(context.project));
    // A later failure must not turn an already recovered process into a foreign PID.
    await persist(context, saved, false);
    if (outcome) throw outcome;
  }
  const restored = await readApps(context.project);
  for (const expected of saved.processes) assertRestored(expected, restored);
  await savePm2Dump(context.stateRoot);
  await persist(context, { ...saved, status: 'restored' }, false);
  return true;
}
