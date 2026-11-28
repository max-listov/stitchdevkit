import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { snapshots } from '../src/adapters/pm2-inspection.ts';
import { createSystemdSupervisor } from '../src/adapters/systemd.ts';
import type { SystemdSupervisorDriver } from '../src/adapters/systemd-host-driver.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { getReleaseProcessBindingEnvironment } from '../src/contract/environment.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import {
  createRuntimeGeneration,
  generationEnvironment,
} from '../src/runtime/generation.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();

async function fixture() {
  const root = await tempRoot('runtime-generation-');
  const sha = 'a'.repeat(40);
  const releaseRoot = path.join(root, 'releases', sha);
  const stateRoot = path.join(root, 'state');
  await mkdir(path.join(releaseRoot, '.release'), { recursive: true });
  await mkdir(path.join(stateRoot, 'runtime/rehearsals'), { recursive: true });
  const first = portableProject.processes[0];
  if (!first) throw new Error('Fixture process missing');
  const project = defineReleaseProject({
    ...portableProject,
    runtimeRoot: root,
    processes: [
      {
        ...first,
        args: ['--old'],
        interpreter: process.execPath,
        statePathsEnv: { OLD_CACHE: path.join(root, 'cache') },
      },
    ],
  });
  const context: ReleaseProcessContext = {
    project,
    sha,
    releaseRoot,
    stateRoot,
    currentLink: path.join(root, 'current'),
  };
  const generation = createRuntimeGeneration(context, first.name);
  const environment = getReleaseProcessBindingEnvironment(project, first.name, context);
  await writeFile(
    path.join(releaseRoot, '.release.json'),
    JSON.stringify({ sha, runtimeGenerations: { [first.name]: generation } }),
  );
  const nextProject = defineReleaseProject({
    ...project,
    processes: [
      {
        ...generation.process,
        args: ['--new'],
        statePathsEnv: { NEW_CACHE: path.join(root, 'new-cache') },
      },
    ],
  });
  const next: ReleaseProcessContext = {
    ...context,
    project: nextProject,
    sha: 'b'.repeat(40),
    releaseRoot: path.join(root, 'releases', 'b'.repeat(40)),
  };
  return { root, context, next, generation, environment, name: first.name };
}

describe('runtime generation contracts', () => {
  test('PM2 and systemd read the old declaration while a new cache and args are declared', async () => {
    const f = await fixture();
    const app = {
      name: f.name,
      pid: 42,
      pm2_env: {
        ...f.environment,
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        pm_cwd: f.generation.boot.cwd,
        pm_exec_path: process.execPath,
        exec_interpreter: 'none',
        exec_mode: 'fork_mode',
        log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
        args: [f.generation.boot.executable, '--old'],
        pm_out_log_path: path.join(f.context.stateRoot, f.generation.process.logs.out),
        pm_err_log_path: path.join(f.context.stateRoot, f.generation.process.logs.error),
        pm_log_path: path.join(f.context.stateRoot, f.generation.process.logs.combined),
      },
    };
    const pm2 = await snapshots(f.next, [app]);
    expect(pm2[f.name]?.definitionCanonical).toBe(true);
    expect(pm2[f.name]?.releaseEnvironment).toEqual(f.environment);
    const driver: SystemdSupervisorDriver = {
      async observe(unit) {
        return {
          unit,
          state: 'active',
          loadState: 'loaded',
          activeState: 'active',
          subState: 'running',
          pid: 42,
          restartCount: 0,
          startedAt: 1,
          runtime: {
            cwd: f.generation.boot.cwd,
            executable: process.execPath,
            argv: [process.execPath, f.generation.boot.executable, '--old'],
            environment: f.environment,
          },
        };
      },
      async writeBinding() {
        throw new Error('Read must not mutate');
      },
      async restart() {
        throw new Error('Read must not mutate');
      },
      async stop() {
        throw new Error('Read must not mutate');
      },
    };
    const supervisor = createSystemdSupervisor({
      processes: { [f.name]: { unit: 'fixture.service' } },
      driver,
    });
    const systemd = await supervisor.inspect(f.next);
    expect(systemd[f.name]?.definitionCanonical).toBe(true);
    expect(systemd[f.name]?.releaseEnvironment).toEqual(f.environment);
    expect(() =>
      generationEnvironment(f.next, f.name, {
        sha: f.context.sha,
        releaseRoot: f.context.releaseRoot,
        runtimeGeneration: f.generation,
        releaseEnvironment: { ...f.environment, UNDECLARED: '/somewhere' },
      }),
    ).toThrow('not declared');
    expect(() =>
      generationEnvironment(f.next, f.name, {
        sha: f.next.sha,
        releaseRoot: f.context.releaseRoot,
        runtimeGeneration: f.generation,
        releaseEnvironment: f.environment,
      }),
    ).toThrow('provenance');
    expect(() =>
      generationEnvironment(f.next, f.name, {
        sha: f.next.sha,
        releaseRoot: f.next.releaseRoot,
        releaseEnvironment: {
          ...f.environment,
          DEVKIT_RELEASE_SHA: f.next.sha,
          DEVKIT_RELEASE_ROOT: f.next.releaseRoot,
        },
      }),
    ).toThrow('NEW_CACHE');
  });

  test.each(['args', 'executable', 'cwd'])(
    'PM2 rejects observed old %s drift as canonical evidence',
    async (field) => {
      const f = await fixture();
      const pm2 = await snapshots(f.next, [
        {
          name: f.name,
          pid: 42,
          pm2_env: {
            ...f.environment,
            status: 'online',
            restart_time: 0,
            pm_uptime: 1,
            pm_cwd: field === 'cwd' ? f.context.releaseRoot : f.generation.boot.cwd,
            pm_exec_path:
              field === 'executable'
                ? path.join(f.context.releaseRoot, 'foreign.js')
                : f.generation.boot.executable,
            exec_interpreter: process.execPath,
            exec_mode: 'fork_mode',
            log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
            args: field === 'args' ? ['--new'] : ['--old'],
            pm_out_log_path: path.join(
              f.context.stateRoot,
              f.generation.process.logs.out,
            ),
            pm_err_log_path: path.join(
              f.context.stateRoot,
              f.generation.process.logs.error,
            ),
            pm_log_path: path.join(
              f.context.stateRoot,
              f.generation.process.logs.combined,
            ),
          },
        },
      ]);
      expect(pm2[f.name]?.definitionCanonical).toBe(false);
    },
  );

  test.each(['args', 'executable', 'cwd'])(
    'systemd refuses historical %s drift before serving mutation',
    async (field) => {
      const f = await fixture();
      let mutations = 0;
      const driver: SystemdSupervisorDriver = {
        async observe(unit) {
          return {
            unit,
            state: 'active',
            loadState: 'loaded',
            activeState: 'active',
            subState: 'running',
            pid: 42,
            restartCount: 0,
            startedAt: 1,
            runtime: {
              cwd: field === 'cwd' ? f.context.releaseRoot : f.generation.boot.cwd,
              executable: field === 'executable' ? '/foreign/bun' : process.execPath,
              argv: [
                process.execPath,
                f.generation.boot.executable,
                field === 'args' ? '--new' : '--old',
              ],
              environment: f.environment,
            },
          };
        },
        async writeBinding() {
          mutations++;
        },
        async restart() {
          mutations++;
        },
        async stop() {
          mutations++;
        },
      };
      const supervisor = createSystemdSupervisor({
        processes: { [f.name]: { unit: 'fixture.service' } },
        driver,
      });
      const before = await supervisor.inspect(f.next);
      expect(before[f.name]?.definitionCanonical).toBe(false);
      await expect(
        supervisor.activate(f.next, {
          privateEnvironment: {},
          sameRelease: false,
          previouslyVerified: false,
          targetBindingStrategy: 'disruptive',
          selectedProcesses: [f.name],
          bindings: {
            [f.name]: { sha: f.next.sha, releaseRoot: f.next.releaseRoot, outputs: {} },
          },
          before,
          actions: { [f.name]: 'reconcile' },
          async switchCurrent() {
            mutations++;
          },
        }),
      ).rejects.toThrow('boot definition is unproven');
      expect(mutations).toBe(0);
    },
  );

  test.each(['add', 'remove', 'rename'])(
    'old generation survives %s of candidate environment names',
    async (change) => {
      const f = await fixture();
      const statePathsEnv: Record<string, string> =
        change === 'add'
          ? { ...f.generation.process.statePathsEnv, NEW_CACHE: path.join(f.root, 'new') }
          : change === 'remove'
            ? {}
            : { RENAMED_CACHE: path.join(f.root, 'renamed') };
      const candidate = {
        ...f.next,
        project: defineReleaseProject({
          ...f.next.project,
          processes: [{ ...f.generation.process, statePathsEnv }],
        }),
      };
      expect(
        generationEnvironment(candidate, f.name, {
          sha: f.context.sha,
          releaseRoot: f.context.releaseRoot,
          runtimeGeneration: f.generation,
          releaseEnvironment: f.environment,
        }),
      ).toEqual(f.environment);
    },
  );
});
