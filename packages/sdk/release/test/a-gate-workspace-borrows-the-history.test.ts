import { describe, expect, test } from 'bun:test';
import { stat } from 'node:fs/promises';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import {
  assertGateWorkspaceFits,
  type DirectSourceGateRun,
  executeDirectSourceGateRun,
} from '../src/transports/direct-gate-evidence.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const plan = ComponentReleasePlanSchema.parse({
  schemaVersion: 5,
  kind: 'full',
  reason: 'the workspace borrows the history',
  changedPaths: ['package.json'],
  adoptionPaths: [],
  controlPlanePaths: [],
  components: ['fixture'],
  gates: ['reads-history'],
  builds: [],
  outputs: [],
  reusedOutputs: [],
  processes: [],
  processOutputs: {},
  probes: [],
  databaseImpact: false,
});

async function headOf(root: string): Promise<string> {
  return (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: root,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout.trim();
}

describe('a gate workspace', () => {
  test('borrows the objects instead of copying them, and its gates still read the history', async () => {
    const fixture = await createLoopbackDeployFixture();
    /*
     * The gate fails unless the checkout holds no objects of its own — they are
     * read through `alternates` — and the history is still readable from it.
     */
    const project = boundReleaseProject({
      ...fixture.config.project,
      commands: {
        ...fixture.config.project.commands,
        install: { executable: 'bun', args: ['-e', ''] },
        generate: undefined,
      },
      componentCommands: {
        gates: {
          'reads-history': {
            executable: 'bash',
            args: [
              '-c',
              'test -s .git/objects/info/alternates && test -z "$(find .git/objects -type f -path "*/pack/*")" && git log --oneline >/dev/null',
            ],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
        builds: {},
      },
    });
    const run = await executeDirectSourceGateRun({
      project,
      projectRoot: fixture.projectRoot,
      stateRoot: fixture.operatorStateRoot,
      runId: 'fixture-run',
      sha: await headOf(fixture.projectRoot),
      plan,
    });
    expect(run?.gates).toEqual(['reads-history']);
    expect(run?.timing.operations?.map((operation) => operation.id)).toEqual([
      'workspace-acquire',
      'workspace-prepare',
      'gate-execution',
      'source-digest',
      'tool-identity',
      'proof-record',
      'process-lookup',
      'process-termination',
      'filesystem-removal',
    ]);
    if (!run) throw new Error('expected a gate run');
    for (const operation of run.timing.operations ?? []) {
      expect(operation.status).toBe('succeeded');
      expect(Date.parse(operation.startedAt)).toBeGreaterThanOrEqual(
        Date.parse(run.timing.startedAt),
      );
      expect(Date.parse(operation.finishedAt)).toBeLessThanOrEqual(
        Date.parse(run.timing.finishedAt),
      );
    }
    expect(await stat(run.execution.projectRoot).catch(() => null)).toBeNull();
    const measured =
      run.timing.operations?.reduce((sum, operation) => sum + operation.durationMs, 0) ??
      0;
    expect(run.timing.durationMs - measured).toBeGreaterThanOrEqual(0);
    expect(run.timing.durationMs - measured).toBeLessThan(25);
  }, 120_000);

  test('is refused before anything is written when the disk cannot hold it', async () => {
    const fixture = await createLoopbackDeployFixture();
    const sha = await headOf(fixture.projectRoot);
    await expect(
      assertGateWorkspaceFits({
        projectRoot: fixture.projectRoot,
        scratch: fixture.root,
        sha,
        freeBytes: async () => 512 * 1024 * 1024,
      }),
    ).rejects.toThrow('gate-workspace-would-not-fit: 0.50 GiB free');
    /* Negative control: the same tree with room for it is admitted. */
    await assertGateWorkspaceFits({
      projectRoot: fixture.projectRoot,
      scratch: fixture.root,
      sha,
      freeBytes: async () => 8 * 1024 * 1024 * 1024,
    });
  });

  test('a red source gate reports the full envelope after cleanup and keeps the gate failure', async () => {
    const fixture = await createLoopbackDeployFixture();
    const project = boundReleaseProject({
      ...fixture.config.project,
      commands: {
        ...fixture.config.project.commands,
        install: { executable: 'bun', args: ['-e', ''] },
        generate: undefined,
      },
      componentCommands: {
        gates: {
          'reads-history': {
            executable: 'bash',
            args: ['-c', 'exit 37'],
            phase: 'validate',
            dependsOn: [],
            execution: 'source',
          },
        },
        builds: {},
      },
    });
    const timings: DirectSourceGateRun['timing'][] = [];
    const failure = await executeDirectSourceGateRun({
      project,
      projectRoot: fixture.projectRoot,
      stateRoot: fixture.operatorStateRoot,
      runId: 'fixture-run',
      sha: await headOf(fixture.projectRoot),
      plan,
      onTiming: (timing) => timings.push(timing),
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    if (!(failure instanceof AggregateError))
      throw new Error('expected red gate evidence');
    expect(failure.message).toBe(
      'Release gate wave 1 failed: reads-history: Command failed (37): bash -c exit 37',
    );
    expect(failure.errors[0]?.message).toContain('37');
    expect(timings).toHaveLength(1);
    expect(
      timings[0]?.operations?.find((operation) => operation.id === 'gate-execution')
        ?.status,
    ).toBe('failed');
    const removal = timings[0]?.operations?.find(
      (operation) => operation.id === 'filesystem-removal',
    );
    expect(removal?.status).toBe('succeeded');
    expect(Date.parse(timings[0]?.finishedAt ?? '')).toBeGreaterThanOrEqual(
      Date.parse(removal?.finishedAt ?? ''),
    );
  });
});
