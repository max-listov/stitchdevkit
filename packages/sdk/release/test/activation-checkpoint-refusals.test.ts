import { expect, spyOn, test } from 'bun:test';
import { mkdir, readFile, readlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseProcessContext } from '../src/contract/adapters.ts';
import { describeAttemptFailure } from '../src/engine/attempt.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { readReleaseMetadata } from '../src/engine/metadata.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { ReleaseAttemptSchema } from '../src/engine/outcome-schema.ts';
import { runRelease } from '../src/engine/release.ts';
import { minimalFailedActivationCheckpoint } from '../src/engine/stages/activation-failure-checkpoint.ts';
import { activateFilesystemRelease } from '../src/engine/stages/activation-filesystem.ts';
import { activateSupervisorWithHandoff } from '../src/engine/stages/activation-supervisor.ts';
import { supervisorHandoffCapture } from '../src/engine/stages/supervisor-handoff.ts';
import {
  type ProcessActivationEvidence,
  ProcessActivationFailure,
  ProcessActivationIntentSchema,
  type ProcessActivationResult,
} from '../src/process/process-activation.ts';
import { FAILURE_TEXT_MAX_LENGTH } from '../src/terminal/failure-text.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

function unreadableCauses(): unknown[] {
  const messageFailure = new Error('hidden');
  Object.defineProperty(messageFailure, 'message', {
    get() {
      throw new Error('message getter refusal');
    },
  });
  const traversalFailure = new Error('readable root');
  Object.defineProperty(traversalFailure, 'cause', {
    get() {
      throw new Error('cause getter refusal');
    },
  });
  return [Object.create(null), messageFailure, traversalFailure];
}

test('unprintable failure causes cannot erase the typed activation checkpoint', () => {
  const result: ProcessActivationResult = {
    actions: {},
    after: {},
    observation: 'unknown',
    progress: {
      predecessorStop: 'attempted',
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    },
  };
  for (const cause of unreadableCauses()) {
    const failure = new ProcessActivationFailure('Activation refused', result, { cause });
    expect(failure.cause).toBe(cause);
    expect(failure.result).toBe(result);
    expect(failure.message).toContain('Activation refused:');
    expect(failure.message.length).toBeLessThanOrEqual(
      'Activation refused: '.length + FAILURE_TEXT_MAX_LENGTH,
    );
    expect(failure.message).toContain('unavailable');
    const terminalDetail = describeAttemptFailure(failure);
    expect(terminalDetail).toContain('Activation refused');
    expect(terminalDetail).toContain('unavailable');
    expect(Buffer.byteLength(terminalDetail)).toBeLessThanOrEqual(2_003);
  }
});

test('unprintable activation causes still produce a durable failed native attempt', async () => {
  for (const cause of unreadableCauses()) {
    const f = await createReleaseFixture();
    const project = boundReleaseProject({
      ...f.project,
      processSupervisor: {
        ...f.project.processSupervisor,
        async activate(_context, input) {
          throw new ProcessActivationFailure(
            'controlled unreadable activation',
            {
              actions: input.actions,
              after: input.before,
              observation: 'complete',
              progress: {
                predecessorStop: 'not-attempted',
                candidateStart: 'not-attempted',
                currentSwitch: 'not-attempted',
                activationCompleted: false,
              },
            },
            { cause },
          );
        },
      },
    });
    const options = ReleaseOptionsSchema.parse({
      ...f.options,
      project,
      processMode: 'supervisor',
      plan: { ...f.options.plan, databaseImpact: false },
    });
    await expect(runRelease(options)).rejects.toThrow('controlled unreadable activation');
    const layout = createReleaseLayout(options);
    const attempt = ReleaseAttemptSchema.parse(
      JSON.parse(await readFile(layout.attemptReportPath, 'utf8')),
    );
    expect(attempt.status).toBe('failed');
    expect(attempt.finishedAt).not.toBeNull();
    expect(attempt.failureDetail).toContain('controlled unreadable activation');
    expect(attempt.processActivation?.progress).toMatchObject({
      candidateStart: 'not-attempted',
      currentSwitch: 'not-attempted',
      activationCompleted: false,
    });
    expect(attempt.runtimePublication?.status).toBe('not-attempted');
  }
});

test('invalid adapter observations preserve valid retirement facts and measured zero only', () => {
  const now = new Date().toISOString();
  const intent = ProcessActivationIntentSchema.parse({
    schemaVersion: 1,
    planDigest: 'a'.repeat(64),
    selectedProcesses: [],
    actions: {},
    intendedBindings: {},
    previousBindings: {},
    before: {},
    createdAt: now,
  });
  for (const interruptionMs of [null, 0, -1]) {
    const result = minimalFailedActivationCheckpoint({
      intent,
      currentSwitched: false,
      cause: new Error('original adapter failure'),
      result: {
        actions: {},
        after: {},
        observation: 'unknown',
        interruptionMs,
        operations: [{ id: 'readback', durationMs: 1 }],
        predecessorRetirement: {
          supervisor: 'pm2',
          commandCompleted: true,
          stops: [
            {
              name: 'web',
              wave: 0,
              pid: null,
              startedAt: now,
              completedAt: now,
              exitCode: null,
              signal: null,
              status: 'unverified',
              commandIssued: true,
              observedStopped: null,
            },
          ],
        },
      },
    });
    expect(result.operations).toEqual([]);
    expect(result.predecessorRetirement?.stops[0]?.name).toBe('web');
    expect(result.progress?.activationCompleted).toBeFalse();
    expect(result.interruptionMs).toBe(interruptionMs === 0 ? 0 : null);
    expect(result.observation).toBe('unknown');
  }
});

test('filesystem activation keeps the switched current checkpoint if metadata writing refuses', async () => {
  const f = await createReleaseFixture();
  await runRelease(f.options);
  const oldLayout = createReleaseLayout(f.options);
  const metadata = await readReleaseMetadata(oldLayout);
  const options = ReleaseOptionsSchema.parse({ ...f.options, sha: 'b'.repeat(40) });
  const layout = createReleaseLayout(options);
  await mkdir(layout.metadataPath, { recursive: true });
  const observations: ProcessActivationEvidence[] = [];
  try {
    await activateFilesystemRelease({
      options,
      layout,
      metadata,
      activeSha: f.sha,
      planDigest: 'a'.repeat(64),
      onEvidence(evidence) {
        observations.push(evidence);
      },
    });
    throw new Error('Metadata refusal was accepted');
  } catch (error) {
    expect(error).toBeInstanceOf(ProcessActivationFailure);
    if (!(error instanceof ProcessActivationFailure)) throw error;
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect(error.result.progress?.currentSwitch).toBe('completed');
    expect(error.result.progress?.activationCompleted).toBeFalse();
  }
  expect(observations.at(-1)?.progress?.activationCompleted).toBeFalse();
  expect(
    path.resolve(path.dirname(layout.currentLink), await readlink(layout.currentLink)),
  ).toBe(layout.releaseRoot);
});

/** A serving release under PM2, a target supervisor that answers `starts`, and the PM2 commands it got. */
async function handoffFromPm2(starts: boolean) {
  const f = await createReleaseFixture();
  const activeLayout = createReleaseLayout(f.options);
  await mkdir(path.join(activeLayout.releaseRoot, '.release'), { recursive: true });
  await writeFile(
    path.join(activeLayout.releaseRoot, '.release/runtime-manifest.json'),
    JSON.stringify({ targets: [{ kind: 'pm2', processName: 'web' }] }),
  );
  const state = { targetStarted: false };
  const context: ReleaseProcessContext = {
    project: {
      ...f.project,
      processSupervisor: {
        ...f.project.processSupervisor,
        id: 'target',
        async activate() {
          state.targetStarted = true;
          if (!starts)
            throw new ProcessActivationFailure('controlled target refusal', {
              actions: {},
              after: {},
              observation: 'unknown',
            });
          return { actions: {}, after: {}, observation: 'complete' };
        },
      },
    },
    sha: f.sha,
    releaseRoot: activeLayout.releaseRoot,
    stateRoot: activeLayout.stateRoot,
    currentLink: activeLayout.currentLink,
  };
  const activate = (answer: (verb: string) => number) => {
    const calls: string[] = [];
    const run = supervisorHandoffCapture.run(
      async (input) => {
        const verb = input.args[0] ?? 'missing';
        calls.push(verb);
        return {
          stdout: '',
          stderr: `controlled ${verb} answer`,
          exitCode: answer(verb),
        };
      },
      () =>
        activateSupervisorWithHandoff({
          context,
          activeLayout,
          activation: {
            privateEnvironment: {},
            sameRelease: false,
            previouslyVerified: false,
            selectedProcesses: [],
            targetBindingStrategy: 'disruptive',
            actions: {},
            bindings: {},
            before: {},
            async switchCurrent() {},
          },
        }),
    );
    return { run, calls };
  };
  return { state, activate };
}

test('a PM2 stop refusal keeps the stop names and never starts the target supervisor', async () => {
  const { state, activate } = await handoffFromPm2(true);
  const { run, calls } = activate((verb) => (verb === 'stop' ? 7 : 0));
  try {
    await run;
    throw new Error('Stop refusal was accepted');
  } catch (error) {
    if (!(error instanceof ProcessActivationFailure)) throw error;
    expect(String(error.cause)).toContain('supervisor-handoff-stop-refused');
    expect(error.result.predecessorRetirement?.stops[0]).toMatchObject({
      name: 'web',
      commandIssued: true,
      observedStopped: null,
    });
    expect(error.result.progress?.candidateStart).toBe('not-attempted');
    expect(error.result.progress?.predecessorStop).toBe('attempted');
  }
  expect(calls).toEqual(['stop']);
  expect(state.targetStarted).toBeFalse();
});

test('a target that does not start gives the application back to PM2; one that starts takes it from PM2', async () => {
  const refused = await handoffFromPm2(false);
  const said = spyOn(console, 'log');
  try {
    const failed = refused.activate(() => 0);
    await expect(failed.run).rejects.toBeInstanceOf(ProcessActivationFailure);
    expect(refused.state.targetStarted).toBeTrue();
    expect(failed.calls).toEqual(['stop', 'start']);
    /* The release says it gave the application back, in the line an operator reads. */
    expect(said.mock.calls.map(([line]) => String(line))).toContain(
      '↺ supervisor handoff: started web again in PM2',
    );
  } finally {
    said.mockRestore();
  }

  const accepted = await handoffFromPm2(true);
  const started = accepted.activate(() => 0);
  expect((await started.run).predecessorRetirement?.commandCompleted).toBeTrue();
  expect(started.calls).toEqual(['stop', 'delete', 'save']);

  /* A started release is not undone by a dump PM2 refuses to write; the release says so instead. */
  const unsaved = (await handoffFromPm2(true)).activate((verb) =>
    verb === 'save' ? 7 : 0,
  );
  expect((await unsaved.run).predecessorRetirement?.commandCompleted).toBeTrue();
  expect(unsaved.calls).toEqual(['stop', 'delete', 'save']);
});
