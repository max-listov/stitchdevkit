import { beforeAll, expect, test } from 'bun:test';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import type { ReleaseDatabaseMaintenanceCapability } from '../../src/contract/database-adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { waitForWireSocket } from '../../src/node/service/socket-state.ts';
import { generationWireServices } from '../../src/node/service/wire-service-generation.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import type { ReleaseProcessBinding } from '../../src/process/process-binding.ts';
import { createRuntimeGeneration } from '../../src/runtime/generation.ts';
import { createWireStand, WIRE, wireApp } from './pm2-wire-stand.ts';

async function pm2(args: string[]) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'judge' },
  });
}
beforeAll(() => pm2(['ping']));
const EXTRA = {
  ...WIRE,
  id: 'fixture.extra',
  descriptor: 'wire/extra.json',
  socketEnvironment: 'FIXTURE_EXTRA_SOCKET',
};

test('partial publication cleans candidate services; retained generation restores the predecessor; service removal withdraws', async () => {
  const f = await createWireStand();
  const first = f.project.processes[0];
  if (!first) throw new Error('Process missing');
  const multiple = defineReleaseProject({
    ...f.project,
    processes: [{ ...first, wireServices: [WIRE, EXTRA] }],
  });
  const removed = defineReleaseProject({
    ...f.project,
    processes: [{ ...first, wireServices: undefined }],
  });
  const a = await f.candidate('a'.repeat(40));
  const b = await f.candidate('b'.repeat(40), '2', multiple);
  const c = await f.candidate('c'.repeat(40), '3', removed);
  const activate = async (target: typeof a) =>
    f.supervisor.activate(target.context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: ['fixture-api'],
      targetBindingStrategy: 'disruptive',
      actions: { 'fixture-api': 'reconcile' },
      bindings: { 'fixture-api': target.binding },
      before: await f.supervisor.inspect(target.context),
      async switchCurrent() {},
    });
  try {
    await activate(a);
    await f.save(a.binding);
    const declarationA = await f.readDeclaration();
    const file = path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`);
    const time = (await stat(file)).mtimeMs;
    await f.supervisor.activate(a.context, {
      privateEnvironment: {},
      sameRelease: true,
      previouslyVerified: true,
      selectedProcesses: [],
      targetBindingStrategy: 'disruptive',
      actions: { 'fixture-api': 'skip' },
      bindings: { 'fixture-api': a.binding },
      before: await f.supervisor.inspect(a.context),
      async switchCurrent() {},
    });
    expect(await f.readDeclaration()).toBe(declarationA);
    expect((await stat(file)).mtimeMs).toBe(time);
    f.failPublication(EXTRA.id);
    let failure: unknown;
    try {
      await activate(b);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProcessActivationFailure);
    if (!(failure instanceof ProcessActivationFailure)) throw failure;
    expect(failure.result.progress?.candidateStart).toBe('observed');
    expect(await Bun.file(file).exists()).toBeFalse();
    expect(
      await Bun.file(path.join(f.owned.paths.serviceRoot, `${EXTRA.id}.json`)).exists(),
    ).toBeFalse();
    await f.save(b.binding);
    f.failPublication(null);
    await activate(a);
    expect(await f.readDeclaration()).toBe(declarationA);
    await activate(c);
    expect(await Bun.file(file).exists()).toBeFalse();
  } finally {
    await pm2(['delete', 'all']);
  }
}, 40000);

test('partial maintenance removes the stopped service and restores the unchanged live service', async () => {
  const f = await createWireStand();
  const first = f.project.processes[0];
  if (!first || !f.project.database) throw new Error('Fixture declarations missing');
  const names = ['fixture-api', 'fixture-other'];
  const unreachable = async (): Promise<never> => {
    throw new Error('SQL operation is outside this control');
  };
  const maintenance: ReleaseDatabaseMaintenanceCapability = {
    id: 'fixture-maintenance',
    processes: names,
    inspect: unreachable,
    enter: unreachable,
    quiesce: unreachable,
    backup: unreachable,
    verifyBackup: unreachable,
    recoverBeforeMutation: unreachable,
    exit: unreachable,
  };
  const project = defineReleaseProject({
    ...f.project,
    database: { ...f.project.database, maintenance },
    processes: [
      first,
      {
        ...first,
        name: 'fixture-other',
        executable: 'wire/extra-app.js',
        wireServices: [EXTRA],
        logs: {
          out: 'logs/extra-out',
          error: 'logs/extra-err',
          combined: 'logs/extra-combined',
        },
      },
    ],
  });
  const a = await f.candidate('d'.repeat(40), '1', project);
  const bindings: Record<string, ReleaseProcessBinding> = {
    'fixture-api': a.binding,
    'fixture-other': {
      ...a.binding,
      runtimeGeneration: createRuntimeGeneration(a.context, 'fixture-other'),
    },
  };
  try {
    await f.supervisor.activate(a.context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: names,
      targetBindingStrategy: 'disruptive',
      actions: { 'fixture-api': 'reconcile', 'fixture-other': 'reconcile' },
      before: {},
      bindings,
      async switchCurrent() {},
    });
    await writeFile(
      path.join(a.context.releaseRoot, '.release.json'),
      JSON.stringify({
        sha: a.context.sha,
        runtimeGenerations: Object.fromEntries(
          names.map((name) => [name, bindings[name]?.runtimeGeneration]),
        ),
        processActivation: { bindings },
      }),
    );
    const other = path.join(f.owned.paths.serviceRoot, `${EXTRA.id}.json`);
    const before = await readFile(other, 'utf8');
    if (!f.supervisor.quiesceMaintenance || !f.supervisor.admitMaintenance)
      throw new Error('Capability missing');
    const admission = await f.supervisor.admitMaintenance(a.context, {
      processes: names,
      selectedProcesses: names,
      bindings,
    });
    await expect(
      f.supervisor.quiesceMaintenance(a.context, {
        processes: names,
        selectedProcesses: names,
        bindings,
        admission,
        async quiesce() {
          const result = await pm2(['stop', 'fixture-api']);
          if (result.exitCode !== 0) throw new Error(result.stderr);
          throw new Error('fixture-partial-maintenance');
        },
      }),
    ).rejects.toThrow();
    expect(
      await Bun.file(path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`)).exists(),
    ).toBeFalse();
    expect(await readFile(other, 'utf8')).toBe(before);
    const observed = await f.supervisor.inspect(a.context);
    expect(observed['fixture-api']?.status).toBe('stopped');
    expect(observed['fixture-other']?.status).toBe('online');
  } finally {
    await pm2(['delete', 'all']);
  }
}, 25000);

test('initial recovery after candidate row disappearance withdraws it and restores the captured legacy process', async () => {
  const f = await createWireStand();
  const legacy = path.join(f.root, 'legacy');
  await mkdir(legacy);
  const script = path.join(legacy, 'app.js');
  await writeFile(script, wireApp);
  const ecosystem = path.join(legacy, 'ecosystem.json');
  await writeFile(
    ecosystem,
    JSON.stringify({
      apps: [
        {
          name: 'fixture-api',
          script,
          cwd: legacy,
          interpreter: process.execPath,
          kill_timeout: 2000,
          env: {},
        },
      ],
    }),
  );
  const initial = await pm2(['start', ecosystem]);
  if (initial.exitCode !== 0) throw new Error(initial.stderr);
  const supervisor = createPm2Supervisor({
    wireServiceDriver: f.driver,
    initialAdoption: {
      processes: {
        'fixture-api': { root: legacy, artifacts: ['app.js'], stateEnvironment: [] },
      },
    },
  });
  const project = defineReleaseProject({
    ...f.project,
    processes: f.project.processes.map((declaration) => ({
      ...declaration,
      stopTimeoutMs: undefined,
    })),
  });
  const a = await f.candidate('e'.repeat(40), '1', project);
  try {
    await supervisor.activate(a.context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      before: await supervisor.inspect(a.context),
      bindings: { 'fixture-api': a.binding },
      async switchCurrent() {},
    });
    await f.save(a.binding);
    expect(await f.readDeclaration()).toContain(WIRE.id);
    const originalPid = (await readApps(project)).find(
      (app) => app.name === 'fixture-api',
    )?.pid;
    const racing = createPm2Supervisor({
      wireServiceDriver: {
        ...f.driver,
        async withdraw(binding) {
          const restart = await pm2(['restart', 'fixture-api']);
          if (restart.exitCode !== 0) throw new Error(restart.stderr);
          return f.driver.withdraw(binding);
        },
      },
    });
    if (!racing.recoverInitial) throw new Error('Recovery missing');
    await expect(racing.recoverInitial(a.context)).rejects.toThrow(
      'initial-pm2-recovery-instance-changed',
    );
    const changed = (await readApps(project)).find((app) => app.name === 'fixture-api');
    expect(changed?.pid).not.toBe(originalPid);
    expect(changed?.pm2_env.status).toBe('online');
    const [wire] = await generationWireServices(a.context, 'fixture-api', a.binding);
    if (!wire) throw new Error('Wire missing');
    await waitForWireSocket(wire.socketPath);
    await f.driver.publish(wire, [wire.fence]);
    await pm2(['delete', 'fixture-api']);
    if (!supervisor.recoverInitial) throw new Error('Recovery missing');
    expect(await supervisor.recoverInitial(a.context)).toBeTrue();
    expect(
      await Bun.file(path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`)).exists(),
    ).toBeFalse();
    const restored = (await readApps(project)).find((app) => app.name === 'fixture-api');
    expect(restored?.pm2_env.status).toBe('online');
    expect(restored?.pm2_env.pm_cwd).toBe(legacy);
  } finally {
    await pm2(['delete', 'all']);
  }
}, 30000);
