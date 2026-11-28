import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type {
  ReleaseProcessActivationInput,
  ReleaseProcessContext,
} from '../contract/adapters.ts';
import { hashOutputTreesVerbatim } from '../engine/candidate.ts';
import { isEngineBoundPm2App, type Pm2App } from './pm2-definition.ts';
import { readPm2Environment } from './pm2-environment.ts';
import { assertInitialArtifacts, covered } from './pm2-initial-artifacts.ts';
import { checkpoint, persist } from './pm2-initial-checkpoint.ts';
import {
  type InitialPm2Checkpoint,
  InitialPm2CheckpointSchema,
  type Pm2InitialAdoption,
  Pm2InitialAdoptionSchema,
} from './pm2-initial-contract.ts';
import {
  initialStateValue,
  readInitialStateFile,
  verifyInitialState,
} from './pm2-initial-state.ts';

export async function captureInitialPm2(
  context: ReleaseProcessContext,
  input: ReleaseProcessActivationInput,
  apps: Pm2App[],
  declaration: Pm2InitialAdoption | undefined,
): Promise<void> {
  const unbound = apps.filter(
    (app) => !isEngineBoundPm2App(app) && input.actions[app.name] !== 'skip',
  );
  if (!unbound.length) return;
  if (apps.some(isEngineBoundPm2App))
    throw new Error('Initial adoption cannot mix unmanaged and managed predecessors');
  if (!declaration)
    throw new Error(
      'Initial PM2 adoption requires explicit predecessor artifacts and state bindings',
    );
  if (input.targetBindingStrategy !== 'disruptive')
    throw new Error('Initial PM2 adoption requires disruptive activation');
  const declared = Pm2InitialAdoptionSchema.parse(declaration);
  const previous = await checkpoint(context);
  if (previous && previous.status !== 'restored')
    throw new Error(
      'Initial PM2 recovery is pending; recover the captured predecessor before retry',
    );
  const processes: InitialPm2Checkpoint['processes'] = [];
  for (const app of unbound) {
    const spec = declared.processes[app.name];
    if (!spec || app.pm2_env.status !== 'online' || app.pid <= 0)
      throw new Error(`Initial PM2 predecessor is unavailable: ${app.name}`);
    const root = await realpath(spec.root);
    const retainedRoot = path.dirname(context.releaseRoot);
    if (root === retainedRoot || root.startsWith(`${retainedRoot}${path.sep}`))
      throw new Error('Predecessor root must be outside managed release retention');
    const cwd = await realpath(app.pm2_env.pm_cwd);
    const script = await realpath(app.pm2_env.pm_exec_path);
    if (!covered(root, spec.artifacts, script))
      throw new Error(
        `Predecessor executable is outside declared artifacts: ${app.name}`,
      );
    await assertInitialArtifacts(root, spec.artifacts);
    const env = readPm2Environment(app.pm2_env.env);
    // PM2 generates this per-instance token on every start; it is not caller environment.
    delete env.unique_id;
    const interpreter = z.string().min(1).parse(app.pm2_env.exec_interpreter);
    const binding = input.bindings[app.name];
    const releaseProcess = context.project.processes.find(
      (entry) => entry.name === app.name,
    );
    if (!binding || !releaseProcess) throw new Error('Initial target binding is missing');
    if (
      Object.keys(releaseProcess.statePathsEnv).some(
        (name) => !spec.stateEnvironment.includes(name),
      )
    )
      throw new Error('Initial state inventory omits a declared target binding');
    const statePaths: Record<string, string> = {};
    const state = await readInitialStateFile(
      spec.stateEnvironmentFile,
      app.pm2_env.pm_uptime,
    );
    if (state.evidence?.realpath.startsWith(`${retainedRoot}${path.sep}`))
      throw new Error(
        'Predecessor configuration must be outside managed release retention',
      );
    for (const name of spec.stateEnvironment) {
      const oldValue = initialStateValue(name, env, state.values);
      const newValue = binding.releaseEnvironment?.[name];
      if (!oldValue || !newValue || !path.isAbsolute(newValue))
        throw new Error(`Initial state binding must be explicit and absolute: ${name}`);
      const before = await realpath(path.resolve(cwd, oldValue));
      if (before !== (await realpath(newValue)))
        throw new Error(`Initial state binding changes its target: ${name}`);
      if (
        [state.evidence?.path, state.evidence?.realpath].some(
          (file) => file === before || file?.startsWith(`${before}${path.sep}`),
        ) ||
        spec.artifacts.some((artifact) => {
          const file = path.resolve(root, artifact);
          return (
            covered(root, [artifact], before) || file.startsWith(`${before}${path.sep}`)
          );
        })
      )
        throw new Error('Mutable state overlaps predecessor artifacts');
      statePaths[name] = before;
    }
    processes.push({
      name: app.name,
      pid: app.pid,
      startedAt: app.pm2_env.pm_uptime,
      root,
      artifacts: await hashOutputTreesVerbatim(root, spec.artifacts),
      statePaths,
      stateEnvironmentFile: state.evidence,
      configuration: {
        ...app.pm2_env,
        name: app.name,
        script,
        cwd,
        interpreter,
        env,
        out_file: app.pm2_env.pm_out_log_path,
        error_file: app.pm2_env.pm_err_log_path,
        log_file: app.pm2_env.pm_log_path,
      },
    });
  }
  const value = InitialPm2CheckpointSchema.parse({
    schemaVersion: 1,
    sha: context.sha,
    status: 'captured',
    processes,
  });
  for (const process of value.processes) await verifyInitialState(process);
  // A recovered attempt may be retried only after capturing its current serving predecessor.
  await persist(context, value, !previous);
}
