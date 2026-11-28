import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { until } from '../../../../../test/fixtures/until.ts';
import { createPm2Supervisor } from '../../src/adapters/index.ts';
import { readApps } from '../../src/adapters/pm2-inspection.ts';
import type { ReleaseProcessContext } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { hashOutputTrees } from '../../src/engine/candidate.ts';
import { runStageCommand } from '../../src/engine/command.ts';
import {
  ProcessActivationFailure,
  type ProcessActivationResult,
} from '../../src/process/process-activation.ts';
import { ProcessPredecessorStopTimeoutSchema } from '../../src/process/process-activation-stop-timeout.ts';
import type {
  ReleaseProcessBinding,
  ReleaseProcessSnapshot,
} from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';
import {
  STOP_TIMEOUT_SCENARIOS,
  STOP_TIMEOUT_SCENARIOS_ENVIRONMENT,
  type StopTimeoutScenario,
  WINDOW_MS,
} from './pm2-predecessor-stop-timeout-scenarios.ts';

const OLD_SHA = 'a'.repeat(40);
const TARGET_SHA = 'b'.repeat(40);
const DRAIN_MS = 2_000;
const INTERRUPTION = 'fixture-stop-timeout-checkpoint-interrupted';
const ReadySchema = z.strictObject({
  pid: z.number().int().positive(),
  at: z.number(),
  drained: z.boolean(),
});
const manager = Bun.env.PM2_HOME;
if (
  !manager ||
  !path.isAbsolute(manager) ||
  !path.basename(manager).startsWith('pm2-predecessor-timeout-')
)
  throw new Error('This fixture requires its private pm2-predecessor-timeout-* PM2_HOME');

async function pm2(args: string[]) {
  return runStageCommand({
    command: 'pm2',
    args,
    cwd: '/',
    descendants: 'terminate-after-leader',
    timeoutMs: 15_000,
    output: { capture: { maxBytes: 1_048_576 }, exit: 'require-zero' },
  });
}

function workerSource(stateRoot: string, name: string) {
  return `const fs = require('node:fs');
const file = suffix => ${JSON.stringify(path.join(stateRoot, `${name}-`))} + suffix;
const target = process.env.DEVKIT_RELEASE_SHA === ${JSON.stringify(TARGET_SHA)};
process.on('SIGINT', () => {
  fs.writeFileSync(file('signaled'), String(Date.now()));
  setTimeout(() => { fs.writeFileSync(file('drained'), String(Date.now())); process.exit(0); }, ${DRAIN_MS});
});
fs.writeFileSync(file(target ? 'target-ready' : 'old-ready'), JSON.stringify({pid:process.pid,at:Date.now(),drained:fs.existsSync(file('drained'))}));
setInterval(() => {}, 1000);`;
}

async function scenario(options: StopTimeoutScenario) {
  const fixture = await createReleaseFixture();
  const oldRoot = path.join(fixture.runtimeRoot, 'releases', OLD_SHA);
  const targetRoot = path.join(fixture.runtimeRoot, 'releases', TARGET_SHA);
  const stateRoot = path.join(fixture.runtimeRoot, 'state');
  const currentLink = path.join(fixture.runtimeRoot, 'current');
  const names = options.graph
    ? ['dependent', 'provider', 'retained']
    : ['worker', 'retained'];
  const selected = names.filter((name) => name !== 'retained');
  const subject = options.graph ? 'provider' : 'worker';
  const file = (name: string, suffix: string) =>
    path.join(stateRoot, `${name}-${suffix}`);
  const exists = (name: string, suffix: string) => Bun.file(file(name, suffix)).exists();
  await mkdir(oldRoot, { recursive: true });
  await mkdir(targetRoot, { recursive: true });
  await mkdir(path.join(stateRoot, 'logs'), { recursive: true });
  for (const root of [oldRoot, targetRoot])
    for (const name of names)
      await writeFile(path.join(root, `${name}.js`), workerSource(stateRoot, name));
  let prepared = 0;
  let switched = 0;
  const supervisor = createPm2Supervisor({
    applicationLifecycle: {
      timeoutMs: 5_000,
      async prepare() {
        prepared += 1;
        // Reset changes the observed restart epoch without signalling or replacing the worker.
        if (options.tamper === 'readback') await pm2(['reset', subject]);
      },
    },
  });
  const projectFor = (target: boolean) =>
    defineReleaseProject({
      ...fixture.project,
      processSupervisor: supervisor,
      processes: names.map((name) => ({
        name,
        cwd: '.',
        executable: `${name}.js`,
        interpreter: process.execPath,
        outputs: [`${name}.js`],
        stateRootEnv: [],
        ...(name === 'dependent' ? { dependsOn: ['provider'] } : {}),
        ...(!target && name === subject && options.oldTimeoutMs === undefined
          ? {}
          : {
              stopTimeoutMs:
                target || name !== subject ? WINDOW_MS : options.oldTimeoutMs,
            }),
        logs: {
          out: `logs/${name}-out`,
          error: `logs/${name}-error`,
          combined: `logs/${name}-combined`,
        },
      })),
    });
  const oldContext: ReleaseProcessContext = {
    project: projectFor(false),
    sha: OLD_SHA,
    releaseRoot: oldRoot,
    stateRoot,
    currentLink,
  };
  await pm2(['ping']);
  try {
    const initial = await supervisor.activate(oldContext, {
      privateEnvironment: {},
      sameRelease: false,
      previouslyVerified: false,
      selectedProcesses: names,
      targetBindingStrategy: 'disruptive',
      before: {},
      bindings: Object.fromEntries(
        names.map((name) => [name, { sha: OLD_SHA, releaseRoot: oldRoot, outputs: {} }]),
      ),
      actions: Object.fromEntries(names.map((name) => [name, 'reconcile'])),
      async switchCurrent() {
        await symlink(oldRoot, currentLink);
      },
    });
    await until(
      async () => {
        for (const name of names) {
          if (!(await exists(name, 'old-ready'))) return false;
          const ready = ReadySchema.parse(
            JSON.parse(await readFile(file(name, 'old-ready'), 'utf8')),
          );
          if (ready.pid !== initial.after[name]?.pid) return false;
        }
        return true;
      },
      8_000,
      'Predecessors did not become ready',
    );
    const oldBindings: Record<string, ReleaseProcessBinding> = {};
    for (const name of names) {
      const snapshot = initial.after[name];
      if (!snapshot?.runtimeGeneration)
        throw new Error(`Missing old generation: ${name}`);
      oldBindings[name] = {
        sha: OLD_SHA,
        releaseRoot: oldRoot,
        runtimeGeneration: snapshot.runtimeGeneration,
        releaseEnvironment: snapshot.releaseEnvironment,
        outputs: await hashOutputTrees(oldRoot, [`${name}.js`], {
          runtimeStatePaths: snapshot.runtimeGeneration.process.runtimeStatePaths,
        }),
      };
    }
    await writeFile(
      path.join(oldRoot, '.release.json'),
      JSON.stringify({
        sha: OLD_SHA,
        runtimeGenerations: Object.fromEntries(
          names.map((name) => [name, oldBindings[name]?.runtimeGeneration]),
        ),
        processActivation: { bindings: oldBindings },
      }),
    );
    if (options.tamper === 'readback') {
      await pm2(['restart', subject]);
      await until(
        async () => {
          const live = (await supervisor.inspect(oldContext))[subject];
          const ready = ReadySchema.parse(
            JSON.parse(await readFile(file(subject, 'old-ready'), 'utf8')),
          );
          return ready.pid === live?.pid && live?.restartCount === 1;
        },
        8_000,
        'Restart did not establish a distinct epoch',
      );
      await rm(file(subject, 'signaled'));
      await rm(file(subject, 'drained'));
    }
    const before = await supervisor.inspect(oldContext);
    const inputBefore: Record<string, ReleaseProcessSnapshot> = { ...before };
    const original = before[subject];
    if (!original?.runtimeGeneration) throw new Error('Predecessor identity unavailable');
    if (options.tamper === 'pid')
      inputBefore[subject] = { ...original, pid: original.pid + 1 };
    if (options.tamper === 'cwd') inputBefore[subject] = { ...original, cwd: targetRoot };
    if (options.tamper === 'generation')
      inputBefore[subject] = {
        ...original,
        runtimeGeneration: { ...original.runtimeGeneration, digest: '0'.repeat(64) },
      };
    const beforeRows = await readApps(oldContext.project);
    const context: ReleaseProcessContext = {
      ...oldContext,
      project: projectFor(true),
      sha: TARGET_SHA,
      releaseRoot: targetRoot,
      activation: {
        invocationId: randomUUID(),
        attemptId: randomUUID(),
        activationId: randomUUID(),
        sha: TARGET_SHA,
        purpose: 'activation',
      },
    };
    let failure: ProcessActivationFailure | undefined;
    let result: ProcessActivationResult | undefined;
    try {
      result = await supervisor.activate(context, {
        privateEnvironment: {},
        sameRelease: false,
        previouslyVerified: false,
        selectedProcesses: selected,
        targetBindingStrategy: 'disruptive',
        before: inputBefore,
        bindings: Object.fromEntries(
          names.map((name) => {
            const predecessor = oldBindings[name];
            if (!predecessor) throw new Error(`Missing old binding: ${name}`);
            return [
              name,
              selected.includes(name)
                ? { sha: TARGET_SHA, releaseRoot: targetRoot, outputs: {} }
                : predecessor,
            ];
          }),
        ),
        actions: Object.fromEntries(
          names.map((name) => [name, selected.includes(name) ? 'reconcile' : 'skip']),
        ),
        ...(options.interrupt
          ? {
              async checkpoint(observed: ProcessActivationResult) {
                const admitted = observed.operations?.find(
                  (operation) => operation.id === 'inspect',
                )?.predecessorStopTimeouts;
                if (!admitted?.length)
                  throw new Error('Accepted preflight was not checkpointed');
                await writeFile(file(subject, 'checkpoint'), JSON.stringify(admitted));
                throw new Error(INTERRUPTION);
              },
            }
          : {}),
        async switchCurrent() {
          switched += 1;
          await rm(currentLink);
          await symlink(targetRoot, currentLink);
        },
      });
    } catch (error) {
      if (!(error instanceof ProcessActivationFailure)) throw error;
      failure = error;
    }
    const evidence = (failure?.result ?? result)?.operations?.find(
      (operation) => operation.id === 'inspect',
    )?.predecessorStopTimeouts;
    const record = evidence?.find((entry) => entry.name === subject);
    expect(record).toBeDefined();
    if (!evidence || !record) throw new Error('Predecessor admission evidence is absent');
    expect(record).toMatchObject({
      name: subject,
      requiredTimeoutMs: WINDOW_MS,
      commandIssued: false,
      verdict: options.refusal ? 'refused' : 'accepted',
    });
    expect(record?.declaredTimeoutMs).toBe(options.oldTimeoutMs ?? null);
    if (options.refusal || options.interrupt) {
      if (!failure) throw new Error('Expected activation to stop before mutation');
      expect(failure.cause).toBeInstanceOf(Error);
      if (!(failure.cause instanceof Error)) throw failure.cause;
      expect(failure.cause.message).toStartWith(
        options.interrupt
          ? INTERRUPTION
          : `pm2-predecessor-stop-timeout-${options.refusal}:`,
      );
      expect(failure.result.progress).toEqual({
        predecessorStop: 'not-attempted',
        candidateStart: 'not-attempted',
        currentSwitch: 'not-attempted',
        activationCompleted: false,
      });
      expect(record?.refusal).toBe(
        options.interrupt ? null : `pm2-predecessor-stop-timeout-${options.refusal}`,
      );
      if (options.interrupt) {
        const saved = z
          .array(ProcessPredecessorStopTimeoutSchema)
          .parse(JSON.parse(await readFile(file(subject, 'checkpoint'), 'utf8')));
        expect(saved).toEqual(evidence);
        expect(record?.effectiveTimeoutMs).toBe(WINDOW_MS);
        expect(record?.instance).not.toBeNull();
      }
      expect(prepared).toBe(options.tamper === 'readback' ? selected.length : 0);
      expect(switched).toBe(0);
      expect(await readlink(currentLink)).toBe(oldRoot);
      const afterRows = await readApps(context.project);
      for (const name of names) {
        const old = beforeRows.find((row) => row.name === name);
        const after = afterRows.find((row) => row.name === name);
        expect(after?.pid).toBe(old?.pid);
        expect(after?.pm2_env.kill_timeout).toBe(old?.pm2_env.kill_timeout);
        expect(after?.pm2_env.restart_time).toBe(
          options.tamper === 'readback' && name === subject
            ? 0
            : old?.pm2_env.restart_time,
        );
        expect(await exists(name, 'signaled')).toBe(false);
        expect(await exists(name, 'target-ready')).toBe(false);
      }
      if (options.refusal === 'unproven') expect(record?.effectiveTimeoutMs).toBeNull();
    } else {
      if (failure) throw failure;
      if (!result) throw new Error('Missing activation result');
      await until(
        () => exists(subject, 'target-ready'),
        8_000,
        'Successor did not start',
      );
      const signaledAt = Number(await readFile(file(subject, 'signaled'), 'utf8'));
      const drainedAt = Number(await readFile(file(subject, 'drained'), 'utf8'));
      const ready = ReadySchema.parse(
        JSON.parse(await readFile(file(subject, 'target-ready'), 'utf8')),
      );
      expect(drainedAt - signaledAt).toBeGreaterThan(1_600);
      expect(ready.drained).toBe(true);
      expect(ready.at).toBeGreaterThanOrEqual(drainedAt);
      expect(result.after.retained?.pid).toBe(before.retained?.pid);
      expect(result.after.retained?.restartCount).toBe(before.retained?.restartCount);
      expect(record?.effectiveTimeoutMs).toBe(WINDOW_MS);
      expect(record?.source).toBe('pm2-row');
      expect(switched).toBe(1);
    }
  } finally {
    await pm2(['delete', ...names]);
  }
}

const selected = z
  .array(z.string())
  .min(1)
  .parse(JSON.parse(Bun.env[STOP_TIMEOUT_SCENARIOS_ENVIRONMENT] ?? 'null'));

test('native PM2 stop-budget proof and refusal controls preserve serving predecessors', async () => {
  for (const name of selected) {
    const options = STOP_TIMEOUT_SCENARIOS[name];
    if (!options) throw new Error(`Unknown stop-timeout scenario: ${name}`);
    await scenario(options);
  }
  console.log(`NATIVE_PM2_PREDECESSOR_STOP_TIMEOUT_VERIFIED ${JSON.stringify(selected)}`);
}, 85_000);
