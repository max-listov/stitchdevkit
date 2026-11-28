import { describe, expect, test } from 'bun:test';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { isCanonicalPm2App, type Pm2App } from '../src/adapters/pm2-definition.ts';
import { mutateProcesses } from '../src/adapters/pm2-mutation.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseProjectSchema } from '../src/contract/project-validation.ts';
import {
  createRuntimeGeneration,
  generationEnvironment,
} from '../src/runtime/generation.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const sha = 'c'.repeat(40);

/*
 * What an ecosystem file used to carry for a process — a fixed value it reads, the
 * interpreter's own arguments and when PM2 restarts it — is declared on the process, so the
 * definition DevKit generates carries it and the definition check holds PM2 to it.
 */
const declared = {
  interpreter: '/usr/local/bin/bun',
  interpreterArgs: ['--bun'],
  environment: { NODE_ENV: 'production', LISTEN_PORT: '3220' },
  restart: {
    maxMemoryBytes: 1_073_741_824,
    minUptimeMs: 60_000,
    maxRestarts: 10,
    backoffMs: 100,
  },
};

function processWith(extra: object) {
  const first = portableProject.processes[0];
  if (!first) throw new Error('Fixture process missing');
  return { ...first, ...extra };
}

function contextWith(extra: object, roots?: { release: string; state: string }) {
  const context: ReleaseProcessContext = {
    project: defineReleaseProject({
      ...portableProject,
      processes: [processWith(extra)],
    }),
    sha,
    releaseRoot: roots?.release ?? `/srv/example-service/releases/${sha}`,
    stateRoot: roots?.state ?? '/srv/example-service/state',
    currentLink: '/srv/example-service/current',
  };
  return context;
}

const name = processWith({}).name;

describe('a process declares what its ecosystem file carried', () => {
  test('refuses interpreter arguments without an interpreter and a fixed engine name', () => {
    const { interpreter: _none, ...withoutInterpreter } = processWith({
      interpreterArgs: ['--bun'],
    });
    for (const process of [
      withoutInterpreter,
      processWith({ environment: { DEVKIT_RELEASE_SHA: 'x' } }),
    ]) {
      expect(
        ReleaseProjectSchema.safeParse({ ...portableProject, processes: [process] })
          .success,
      ).toBe(false);
    }
  });

  test('the generated definition carries the value, the arguments and the policy', async () => {
    const root = await tempRoot('pm2-declared-process-');
    const context = contextWith(declared, {
      release: path.join(root, 'release'),
      state: path.join(root, 'state'),
    });
    context.project = defineReleaseProject({
      ...context.project,
      environmentFile: path.join(root, 'private.env'),
    });
    await writeFileExactMode(context.project.environmentFile, '', { mode: 0o600 });
    const generation = createRuntimeGeneration(context, name);
    expect(generation.boot.interpreterArgs).toEqual(['--bun']);
    // A fake `pm2` copies the ecosystem file it is given, so the test reads what PM2 would.
    const bin = path.join(root, 'bin');
    await mkdir(bin, { recursive: true });
    await mkdir(context.releaseRoot, { recursive: true });
    const copy = path.join(root, 'ecosystem.copy.json');
    await writeFileExactMode(
      path.join(bin, 'pm2'),
      `#!/bin/sh\nif [ "$1" = start ]; then cp "$2" ${copy}; fi\n`,
      { mode: 0o755 },
    );
    await mutateProcesses({
      privateEnvironment: {},
      context,
      bindings: {
        [name]: {
          sha,
          releaseRoot: context.releaseRoot,
          runtimeGeneration: generation,
          outputs: {},
        },
      },
      actions: { [name]: 'reconcile' },
      registeredNames: new Set(),
      activationEnvironment: { PATH: `${bin}:/usr/bin:/bin` },
    });
    const [app] = z
      .object({ apps: z.array(z.looseObject({ env: z.record(z.string(), z.string()) })) })
      .parse(JSON.parse(await readFile(copy, 'utf8'))).apps;
    expect(app?.env.NODE_ENV).toBe('production');
    expect(app).not.toHaveProperty('interpreter_args');
    /* The interpreter is the program and its arguments precede the entry: PM2 never loads it. */
    expect(app).toMatchObject({
      script: generation.boot.interpreter,
      interpreter: 'none',
      args: ['--bun', generation.boot.executable, ...generation.boot.args],
      max_memory_restart: 1_073_741_824,
      min_uptime: 60_000,
      max_restarts: 10,
      exp_backoff_restart_delay: 100,
    });
  });

  test('a process PM2 reports without the value or with another policy is not canonical', () => {
    const context = contextWith(declared);
    const generation = createRuntimeGeneration(context, name);
    const interpreter = generation.boot.interpreter;
    if (!interpreter) throw new Error('the declaration names an interpreter');
    const app = (reported: Record<string, unknown>): Pm2App => ({
      name,
      pid: 1,
      pm2_env: {
        status: 'online',
        restart_time: 0,
        pm_uptime: 1,
        pm_cwd: generation.boot.cwd,
        pm_exec_path: interpreter,
        exec_interpreter: 'none',
        exec_mode: 'fork_mode',
        log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
        args: ['--bun', generation.boot.executable, ...generation.boot.args],
        pm_out_log_path: path.join(context.stateRoot, generation.process.logs.out),
        pm_err_log_path: path.join(context.stateRoot, generation.process.logs.error),
        pm_log_path: path.join(context.stateRoot, generation.process.logs.combined),
        DEVKIT_RELEASE_SHA: sha,
        DEVKIT_RELEASE_ROOT: context.releaseRoot,
        ...generationEnvironment(context, name, {
          sha,
          releaseRoot: context.releaseRoot,
        }),
        max_memory_restart: 1_073_741_824,
        min_uptime: 60_000,
        max_restarts: 10,
        exp_backoff_restart_delay: 100,
        ...reported,
      },
    });
    expect(isCanonicalPm2App(context, app({}))).toBe(true);
    // An ecosystem file that wrote the port as a number leaves PM2 reporting the number.
    expect(isCanonicalPm2App(context, app({ LISTEN_PORT: 3220 }))).toBe(true);
    expect(isCanonicalPm2App(context, app({ LISTEN_PORT: 3221 }))).toBe(false);
    expect(isCanonicalPm2App(context, app({ NODE_ENV: 'development' }))).toBe(false);
    expect(isCanonicalPm2App(context, app({ max_memory_restart: 536_870_912 }))).toBe(
      false,
    );
    expect(
      isCanonicalPm2App(
        context,
        app({ args: [generation.boot.executable, ...generation.boot.args] }),
      ),
    ).toBe(false);
  });
});
