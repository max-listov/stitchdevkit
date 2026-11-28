import { beforeAll, expect, test } from 'bun:test';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import { runRelease } from '../../src/engine/release.ts';
import { generationWireServices } from '../../src/node/service/wire-service-generation.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import { ProcessStopEvidenceSchema } from '../../src/process/process-activation-stop.ts';
import { createWireStand, WIRE } from './pm2-wire-stand.ts';

async function pm2(args: string[]) {
  const result = await runStageCommand({
    command: 'pm2',
    args,
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 10000,
    output: { capture: { maxBytes: 1048576 }, exit: 'judge' },
  });
  if (
    result.exitCode !== 0 &&
    !(
      args[0] === 'delete' &&
      `${result.stdout}${result.stderr}`.includes('No process found')
    )
  )
    throw new Error(`Private PM2 command failed: ${result.stdout}${result.stderr}`);
}
beforeAll(() => pm2(['ping']));

test('public generic engine publishes A, replaces with B, and automatically restores A after failed verification', async () => {
  const f = await createWireStand();
  const a = await f.commit('a');
  const options = (sha: string, command: 'bootstrap' | 'auto') =>
    ReleaseOptionsSchema.parse({
      ...f.options,
      sha,
      command,
      processMode: 'supervisor',
      project: f.project,
      nodeProfileFile: f.owned.paths.profileFile,
      plan: {
        ...f.options.plan,
        outputs: ['wire'],
        processOutputs: { 'fixture-api': ['wire'] },
      },
    });
  try {
    await runRelease(options(a, 'bootstrap'));
    const declarationA = await f.readDeclaration();
    expect(declarationA).toContain('fixture.api');
    const before = await f.supervisor.inspect(f.context(a));
    const b = await f.commit('b');
    const original = f.project.processSupervisor.assertHealthy;
    const unhealthy = defineReleaseProject({
      ...f.project,
      processSupervisor: {
        ...f.supervisor,
        async assertHealthy(context, input) {
          await original(context, input);
          if (context.sha === b) throw new Error('fixture-post-activation-failure');
        },
      },
    });
    await expect(
      runRelease({ ...options(b, 'auto'), project: unhealthy }),
    ).rejects.toThrow();
    expect(await f.readDeclaration()).toBe(declarationA);
    const after = await f.supervisor.inspect(f.context(a));
    expect(after['fixture-api']?.releaseSha).toBe(a);
    expect(after['fixture-api']?.pid).not.toBe(before['fixture-api']?.pid);
    expect(
      await readFile(path.join(f.runtimeRoot, 'state/runtime/verification.json'), 'utf8'),
    ).toContain(a);
  } finally {
    await pm2(['delete', 'all']);
  }
}, 60000);

test('same-SHA selected repair preserves the process, foreign cleanup cannot remove its successor, and unclean stop withdraws', async () => {
  const f = await createWireStand();
  const a = await f.candidate('a'.repeat(40));
  const b = await f.candidate('b'.repeat(40), '2');
  const activate = async (target: typeof a, sameRelease = false, skip = false) =>
    f.supervisor.activate(target.context, {
      privateEnvironment: {},
      sameRelease,
      previouslyVerified: skip,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': skip ? 'skip' : sameRelease ? 'reload' : 'reconcile' },
      before: await f.supervisor.inspect(target.context),
      bindings: { 'fixture-api': target.binding },
      async switchCurrent() {},
    });
  try {
    await activate(a);
    await f.save(a.binding);
    const [wireA] = await generationWireServices(a.context, 'fixture-api', a.binding);
    if (!wireA) throw new Error('Wire binding missing');
    const first = await f.supervisor.inspect(a.context);
    const file = path.join(f.owned.paths.serviceRoot, `${WIRE.id}.json`);
    await rm(file);
    await activate(a, true, true);
    expect((await f.supervisor.inspect(a.context))['fixture-api']?.pid).toBe(
      first['fixture-api']?.pid,
    );
    const repaired = await stat(file);
    await activate(a, true, true);
    expect((await stat(file)).mtimeMs).toBe(repaired.mtimeMs);
    await pm2(['stop', 'fixture-api']);
    const replacement = await activate(b);
    const stop = replacement.operations
      ?.find((operation) => operation.id === 'delete')
      ?.stops?.find((entry) => entry.name === 'fixture-api');
    expect(ProcessStopEvidenceSchema.parse(stop)).toMatchObject({
      pid: null,
      status: 'already-stopped',
      commandIssued: false,
      observedStopped: true,
      exitCode: null,
      signal: null,
      journalExitCode: null,
      removed: true,
    });
    await f.save(b.binding);
    const declarationB = await f.readDeclaration();
    await expect(f.driver.withdraw(wireA)).rejects.toThrow(
      'wire-service-binding-changed',
    );
    expect(await f.readDeclaration()).toBe(declarationB);
    await writeFile(path.join(b.context.stateRoot, 'bad-exit'), '1');
    let failure: unknown;
    try {
      await activate(a);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProcessActivationFailure);
    expect(await Bun.file(file).exists()).toBeFalse();
  } finally {
    await pm2(['delete', 'all']);
  }
}, 35000);

test('missing node policy refuses before predecessor stop and no ambient node path is selected', async () => {
  const f = await createWireStand();
  const a = await f.candidate('c'.repeat(40));
  try {
    await f.supervisor.activate(a.context, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      targetBindingStrategy: 'disruptive',
      selectedProcesses: ['fixture-api'],
      actions: { 'fixture-api': 'reconcile' },
      before: {},
      bindings: { 'fixture-api': a.binding },
      async switchCurrent() {},
    });
    await f.save(a.binding);
    const before = await f.supervisor.inspect(a.context);
    const supervisor = createPm2Supervisor({
      wireServiceDriver: {
        ...f.driver,
        check: async () => ({
          schema: 'node-wire-service/v1',
          status: 'not-declared',
          detail: 'fixture missing policy',
        }),
      },
    });
    await expect(
      supervisor.activate(a.context, {
        privateEnvironment: {},
        sameRelease: true,
        previouslyVerified: false,
        targetBindingStrategy: 'disruptive',
        selectedProcesses: ['fixture-api'],
        actions: { 'fixture-api': 'reload' },
        before,
        bindings: { 'fixture-api': a.binding },
        async switchCurrent() {},
      }),
    ).rejects.toThrow();
    expect((await f.supervisor.inspect(a.context))['fixture-api']?.pid).toBe(
      before['fixture-api']?.pid,
    );
    expect(await f.readDeclaration()).toContain(WIRE.id);
  } finally {
    await pm2(['delete', 'all']);
  }
}, 20000);
