import { describe, expect, test } from 'bun:test';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, writeFileExactMode } from 'stitchdevkit';
import { z } from 'zod';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { isCanonicalPm2App, type Pm2App } from '../src/adapters/pm2-definition.ts';
import { mutateProcesses } from '../src/adapters/pm2-mutation.ts';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { ReleaseProcessSchema } from '../src/contract/release-process.ts';
import {
  createRuntimeGeneration,
  generationEnvironment,
} from '../src/runtime/generation.ts';
import { portableProject } from './fixtures/portable-project.ts';

const tempRoot = temporaryRoots();
const sha = 'b'.repeat(40);

function processWith(stopTimeoutMs?: number) {
  const first = portableProject.processes[0];
  if (!first) throw new Error('Fixture process missing');
  const { stopTimeoutMs: _declared, ...rest } = first;
  return { ...rest, ...(stopTimeoutMs === undefined ? {} : { stopTimeoutMs }) };
}

function contextWith(stopTimeoutMs?: number): ReleaseProcessContext {
  return {
    project: defineReleaseProject({
      ...portableProject,
      processes: [processWith(stopTimeoutMs)],
    }),
    sha,
    releaseRoot: `/srv/example-service/releases/${sha}`,
    stateRoot: '/srv/example-service/state',
    currentLink: '/srv/example-service/current',
  };
}

describe('the stop window of a process', () => {
  test.each([0, -1, 1.5, 605_001])('refuses a window of %p', (value) => {
    expect(() => ReleaseProcessSchema.parse(processWith(value))).toThrow();
  });

  test('keeps the generation digest of a process that declares no window', () => {
    const undeclared = createRuntimeGeneration(contextWith(), processWith().name);
    expect('stopTimeoutMs' in undeclared.process).toBe(false);
    const declared = createRuntimeGeneration(contextWith(30_000), processWith().name);
    expect(declared.process.stopTimeoutMs).toBe(30_000);
    expect(declared.digest).not.toBe(undeclared.digest);
    const { digest, ...content } = undeclared;
    expect(canonicalDigest(content)).toBe(digest);
  });

  test.each([
    [undefined, false],
    [310_000, true],
  ])('writes kill_timeout into the generated definition: %p', async (window, written) => {
    const root = await tempRoot('pm2-stop-window-');
    const context: ReleaseProcessContext = {
      ...contextWith(window),
      releaseRoot: path.join(root, 'release'),
      stateRoot: path.join(root, 'state'),
    };
    context.project = defineReleaseProject({
      ...context.project,
      environmentFile: path.join(root, 'private.env'),
    });
    await writeFileExactMode(context.project.environmentFile, '', { mode: 0o600 });
    const name = processWith().name;
    const generation = createRuntimeGeneration(context, name);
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
      .object({ apps: z.array(z.looseObject({ name: z.string() })).length(1) })
      .parse(JSON.parse(await readFile(copy, 'utf8'))).apps;
    expect(app?.name).toBe(name);
    expect(Object.hasOwn(app ?? {}, 'kill_timeout')).toBe(written);
    if (written) expect(app?.kill_timeout).toBe(310_000);
  });

  test('is compared with what PM2 reports only when the process declares it', () => {
    const name = processWith().name;
    const app = (window: number | undefined, reported: number | undefined): Pm2App => {
      const context = contextWith(window);
      const generation = createRuntimeGeneration(context, name);
      return {
        name,
        pid: 1,
        pm2_env: {
          status: 'online',
          restart_time: 0,
          pm_uptime: 1,
          pm_cwd: generation.boot.cwd,
          pm_exec_path: generation.boot.executable,
          exec_interpreter: generation.boot.interpreter ?? 'none',
          exec_mode: 'fork_mode',
          log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
          args: generation.boot.args,
          pm_out_log_path: path.join(context.stateRoot, generation.process.logs.out),
          pm_err_log_path: path.join(context.stateRoot, generation.process.logs.error),
          pm_log_path: path.join(context.stateRoot, generation.process.logs.combined),
          ...(reported === undefined ? {} : { kill_timeout: reported }),
          DEVKIT_RELEASE_SHA: sha,
          DEVKIT_RELEASE_ROOT: context.releaseRoot,
          ...generationEnvironment(context, name, {
            sha,
            releaseRoot: context.releaseRoot,
          }),
        },
      };
    };
    expect(isCanonicalPm2App(contextWith(310_000), app(310_000, 310_000))).toBe(true);
    expect(isCanonicalPm2App(contextWith(310_000), app(310_000, 1_600))).toBe(false);
    expect(isCanonicalPm2App(contextWith(310_000), app(310_000, undefined))).toBe(false);
    expect(isCanonicalPm2App(contextWith(), app(undefined, 1_600))).toBe(true);
    expect(isCanonicalPm2App(contextWith(), app(undefined, undefined))).toBe(true);
  });
});
