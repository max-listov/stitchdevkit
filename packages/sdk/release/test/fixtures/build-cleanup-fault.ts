import { mock } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { STAGE_COMMAND_CEILING_MS } from '../../src/engine/command.ts';

// Run by a plain `bun` process, not a test runner: the script removes its own directory.
const tempRoot = temporaryRoots({ outsideRunner: 'caller-owns' });

const root = await tempRoot('devkit-cleanup-fault-');
try {
  let checks = 0;
  let stops = 0;
  const fault = process.argv[2];
  const sourceRoot = path.resolve(import.meta.dir, '../../src');
  mock.module(path.join(sourceRoot, 'build/build-resource-host.ts'), () => ({
    prepareBuildHost: async () => ({ slice: 'fixture.slice', locks: root }),
    stopBuildScope: async () => {
      stops += 1;
    },
  }));
  mock.module(path.join(sourceRoot, 'engine/stage-log.ts'), () => ({
    recordEngineEvidence: (text: string) => {
      if (fault === 'log' && text === 'outcome') throw new Error('evidence-log-fault');
    },
  }));
  // biome-ignore lint/plugin: The isolated fault fixture registers native mocks before loading their owner.
  const { buildExecution } = await import('../../src/build/build-resource-context.ts');
  // biome-ignore lint/plugin: The isolated fault fixture registers native mocks before loading their owner.
  const { runBuildResourceCommand } = await import(
    '../../src/build/build-resource-command.ts'
  );
  // biome-ignore lint/plugin: The isolated fault fixture registers native mocks before loading their owner.
  const { BuildResourcePolicySchema } = await import(
    '../../src/build/build-resource-contract.ts'
  );
  const policy = BuildResourcePolicySchema.parse({
    memoryMb: 384,
    cpuPercent: 100,
    tasksMax: 96,
    servingMemoryMb: 64,
    defaultClass: 'build',
    waitSeconds: 1,
    runSeconds: 1,
    classes: { build: { slots: 1, memoryMb: 128, cpuPercent: 100, tasksMax: 32 } },
  });
  let failure: unknown;
  try {
    await buildExecution.run(
      {
        policy,
        stateRoot: root,
        assertNotCancelled: async () => {
          checks += 1;
        },
      },
      () =>
        runBuildResourceCommand(
          {
            command: '/bin/false',
            args: [],
            cwd: root,
            descendants: 'terminate-after-leader',
            output: 'operator',
            timeoutMs: STAGE_COMMAND_CEILING_MS,
          },
          async (input) => {
            const outcome = input.args.find((arg) => arg.endsWith('.outcome.json'));
            const refusal = input.args.find((arg) => arg.endsWith('.refusal.json'));
            if (!outcome || !refusal) throw new Error('fixture-path-missing');
            if (fault === 'read' || fault === 'outcome-rm') await mkdir(outcome);
            else await writeFile(outcome, 'outcome');
            if (fault === 'refusal-rm') await mkdir(refusal);
            if (fault === 'refusal-json') await writeFile(refusal, '{broken');
            throw new Error('primary-execution-fault');
          },
        ),
    );
  } catch (error) {
    failure = error;
  }
  const causes = failure instanceof AggregateError ? failure.errors : [failure];
  if (
    !causes.some(
      (error) => error instanceof Error && error.message === 'primary-execution-fault',
    )
  )
    throw new Error('primary-cause-lost');
  if (fault === 'refusal-json' && !causes.some((error) => error instanceof SyntaxError))
    throw new Error('parse-cause-lost');
  if (causes.length < 2) throw new Error('cleanup-cause-lost');
  if (stops !== 1) throw new Error('scope-not-finalized');
  const finishedChecks = checks;
  // sleeps: a quiet window: the watcher of a finished build must not take another reading.
  await Bun.sleep(150);
  if (checks !== finishedChecks) throw new Error('monitor-still-running');
  console.log('cleanup-qualified');
} finally {
  await tempRoot.removeAll();
}
