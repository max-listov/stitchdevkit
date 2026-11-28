import { expect, test } from 'bun:test';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { mutateProcesses } from '../src/adapters/pm2-mutation.ts';
import { defineReleaseProject } from '../src/contract/project.ts';
import { readPrivateRuntimeEnvironment } from '../src/engine/env.ts';
import { generationEnvironment } from '../src/runtime/generation.ts';
import { pm2PrivateRuntimeFixture } from './fixtures/pm2-private-runtime.ts';

test('PM2 receives the private file below authoritative generation bindings without CLI inheritance', async () => {
  const f = await pm2PrivateRuntimeFixture();
  await mutateProcesses({
    context: f.context,
    bindings: { [f.name]: f.binding },
    actions: { [f.name]: 'reconcile' },
    registeredNames: new Set(),
    privateEnvironment: await readPrivateRuntimeEnvironment(f.environmentFile),
    activationEnvironment: f.activationEnvironment,
  });
  const app = await f.application();
  expect(app.env.RUNTIME_KEY).toBe('private-runtime-fixture');
  expect(app.env.DATABASE_URL).toBe('issued-database');
  expect(app.env.SERVICE_PORT).toBe('31000');
  expect(app.env.DEVKIT_RELEASE_SHA).toBe(f.context.sha);
  expect(app.env.DEVKIT_RELEASE_ROOT).toBe(f.context.releaseRoot);
  expect(app.env.DEVKIT_RELEASE_STATE_ROOT).toBe(f.context.stateRoot);
  expect(app.env.RUNTIME_DATA_ROOT).toBe(f.context.stateRoot);
  expect(app.env.FIXED_SETTING).toBe('retained-setting');
  expect(app.env.OPERATOR_ONLY).toBeUndefined();
  expect(app.env.DEVKIT_APPLICATION_ACTIVATION_CONTEXT).toBe('canonical-context');
  expect(await f.cli()).toEqual({ privateKey: null, operatorOnly: 'caller-only' });
  expect(JSON.stringify(f.generation)).not.toContain('private-runtime-fixture');
  expect(generationEnvironment(f.context, f.name, f.binding)).not.toHaveProperty(
    'RUNTIME_KEY',
  );
});

test('a retained PM2 generation keeps its own declaration under the deployment private file', async () => {
  const f = await pm2PrivateRuntimeFixture();
  const next = {
    ...f.context,
    sha: 'b'.repeat(40),
    releaseRoot: `${f.context.releaseRoot}-next`,
    project: defineReleaseProject({
      ...f.context.project,
      processes: [
        { ...f.generation.process, environment: { FIXED_SETTING: 'future-setting' } },
      ],
    }),
  };
  await mkdir(next.releaseRoot);
  const binding = {
    ...f.binding,
    releaseEnvironment: generationEnvironment(f.context, f.name, f.binding),
  };
  await mutateProcesses({
    context: next,
    bindings: { [f.name]: binding },
    actions: { [f.name]: 'reload' },
    registeredNames: new Set([f.name]),
    privateEnvironment: await readPrivateRuntimeEnvironment(f.environmentFile),
    activationEnvironment: f.activationEnvironment,
    restoresPredecessor: true,
  });
  const app = await f.application();
  expect(app.env.RUNTIME_KEY).toBe('private-runtime-fixture');
  expect(app.env.FIXED_SETTING).toBe('retained-setting');
  expect(app.env.DEVKIT_RELEASE_SHA).toBe(f.context.sha);
  expect(app.env.DEVKIT_RELEASE_ROOT).toBe(f.context.releaseRoot);
  expect(binding.releaseEnvironment).not.toHaveProperty('RUNTIME_KEY');
});

test('a PM2 home reached through a link refuses before the registry receives private values', async () => {
  const f = await pm2PrivateRuntimeFixture();
  const home = path.join(f.root, 'linked-pm2-home');
  await mkdir(path.join(f.root, 'pm2-target'));
  await symlink(path.join(f.root, 'pm2-target'), home);
  await expect(
    mutateProcesses({
      context: f.context,
      bindings: { [f.name]: f.binding },
      actions: { [f.name]: 'reconcile' },
      registeredNames: new Set([f.name]),
      privateEnvironment: await readPrivateRuntimeEnvironment(f.environmentFile),
      activationEnvironment: { ...f.activationEnvironment, PM2_HOME: home },
    }),
  ).rejects.toMatchObject({ code: 'ENOTDIR', path: home });
  expect(await f.mutations()).toBe(false);
});

test('a process restored without an activation carries no capture context', async () => {
  const f = await pm2PrivateRuntimeFixture();
  const { DEVKIT_APPLICATION_ACTIVATION_CONTEXT: _capture, ...withoutCapture } =
    f.activationEnvironment;
  await mutateProcesses({
    context: f.context,
    bindings: { [f.name]: f.binding },
    actions: { [f.name]: 'reconcile' },
    registeredNames: new Set(),
    privateEnvironment: await readPrivateRuntimeEnvironment(f.environmentFile),
    activationEnvironment: withoutCapture,
  });
  const app = await f.application();
  expect(app.env).not.toHaveProperty('DEVKIT_APPLICATION_ACTIVATION_CONTEXT');
  expect(app.env.RUNTIME_KEY).toBe('private-runtime-fixture');
});

test('PM2 refuses a home it cannot close before a release runs anything', async () => {
  const f = await pm2PrivateRuntimeFixture();
  const home = path.join(f.root, 'admission-linked-home');
  await mkdir(path.join(f.root, 'admission-target'));
  await symlink(path.join(f.root, 'admission-target'), home);
  const admission = path.resolve(import.meta.dir, '../src/adapters/pm2-activatable.ts');
  const probe = `
import { assertPm2Activatable } from ${JSON.stringify(admission)};
try { await assertPm2Activatable(${JSON.stringify(f.context)}, { stopping: [] }); console.log('admitted'); }
catch (error) { console.log(error && typeof error === 'object' && 'code' in error ? error.code : String(error)); }
`;
  const answer = await requireProcess([process.execPath, '-e', probe], f.root, {
    environmentWith: { PM2_HOME: home },
  });
  expect(answer).toBe('ENOTDIR');
  expect(await f.mutations()).toBe(false);
});
