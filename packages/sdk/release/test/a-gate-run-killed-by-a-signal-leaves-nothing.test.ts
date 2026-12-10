import { describe, expect, test } from 'bun:test';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { measureDirectoryBytes } from 'stitchdevkit';
import { spawnUnderTest, streamText } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { runScratchRoot } from '../../src/run-scratch-root.ts';
import { sweepRunScratch } from '../../src/run-scratch-sweep.ts';

/**
 * The acceptance the report asked for, run rather than argued.
 *
 * A gate run clones the project and installs its dependencies into a workspace
 * of its own — 2.7 and 5.0 GB measured on a shared host — and used to give that
 * back in a `finally`, which covers every ending except the one that happened.
 * Two runs stopped with `SIGTERM` in one day left 7.7 GB behind; the disk fell
 * to 1.8 GB free and the next three runs failed inside a database with no space
 * to write, which reads exactly like a defect in the code under test.
 *
 * **The run under test is a plain `bun` process, and that is the whole reason
 * this file spawns one.** Under `bun test` the question cannot be asked: the
 * suite's own preload wraps the entire run in a scratch root that dies with it,
 * so a leaked workspace inside would be removed along with everything else and
 * the assertion would pass against the very code that caused the incident. That
 * was measured here — the neutralised implementation passed inside `bun test`
 * and fails outside it — which is the only reason the containment did not turn
 * this acceptance into a green line proving nothing.
 *
 * The run is stopped where it is certainly inside its workspace: the install
 * command waits, so the directory exists and the process is in it. What the
 * wait leaves behind is a `bun` that sleeps and then exits on its own —
 * orphaning a process that never ends, to make a point about disk, would be its
 * own defect.
 */
const tempRoot = temporaryRoots();

describe('a gate run stopped by a signal', () => {
  test('takes its workspace with it', async () => {
    const repository = path.resolve(devkitPackageRoot, '../..');
    const source = (...parts: string[]) =>
      JSON.stringify(path.join(repository, ...parts));
    const home = await tempRoot('devkit-signal-acceptance-');
    const scratchBase = path.join(home, 'tmp');
    await mkdir(scratchBase, { recursive: true });
    /* The run takes its scratch in the account's one root under the temporary directory. */
    const scratchRoot = runScratchRoot(scratchBase);

    const script = path.join(home, 'run.ts');
    await writeFile(
      script,
      [
        `import { ComponentReleasePlanSchema } from ${source('packages/sdk/release/src/plan/component-plan-contract.ts')};`,
        `import { boundReleaseProject } from ${source('packages/sdk/release/test/fixtures/bound-release-project.ts')};`,
        `import { runStageCommand, STAGE_OUTPUT_MAX_BYTES, STAGE_QUERY_TIMEOUT_MS } from ${source('packages/sdk/release/src/engine/command.ts')};`,
        `import { executeDirectSourceGateRun } from ${source('packages/sdk/release/src/transports/direct-gate-evidence.ts')};`,
        `import { createLoopbackDeployFixture } from ${source('packages/sdk/release/test/fixtures/loopback-host.ts')};`,
        'const fixture = await createLoopbackDeployFixture();',
        'const project = boundReleaseProject({',
        '  ...fixture.config.project,',
        '  commands: {',
        '    ...fixture.config.project.commands,',
        "    install: { executable: 'bun', args: ['-e', 'await Bun.sleep(20000)'] },",
        '  },',
        '  componentCommands: {',
        '    gates: {',
        "      gate: { executable: 'bun', args: ['-e', ''], phase: 'validate', dependsOn: [], execution: 'source' },",
        '    },',
        '    builds: {},',
        '  },',
        '});',
        'const plan = ComponentReleasePlanSchema.parse({',
        "  schemaVersion: 5, kind: 'full', reason: 'signal acceptance',",
        "  changedPaths: ['package.json'], adoptionPaths: [], controlPlanePaths: [],",
        "  components: ['fixture'], gates: ['gate'], builds: [], outputs: [],",
        '  reusedOutputs: [], processes: [], processOutputs: {}, probes: [], databaseImpact: false,',
        '});',
        'const sha = (await runStageCommand({',
        "  command: 'git', args: ['rev-parse', 'HEAD'], cwd: fixture.projectRoot,",
        "  descendants: 'terminate-after-leader', timeoutMs: STAGE_QUERY_TIMEOUT_MS,",
        "  output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },",
        '})).stdout;',
        "await executeDirectSourceGateRun({ project, projectRoot: fixture.projectRoot, sha, plan, stateRoot: fixture.operatorStateRoot, runId: 'killed-run' });",
      ].join('\n'),
    );

    const child = spawnUnderTest(['bun', script], {
      env: { ...Bun.env, TMPDIR: scratchBase, DEVKIT_TEST_SCRATCH_OWNED: '1' },
      cwd: repository,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const diagnostics = streamText(child.stderr);

    const workspaces = async (): Promise<string[]> =>
      (await readdir(scratchRoot).catch(() => []))
        .filter((name) => name.startsWith('devkit-direct-gates-'))
        .sort();

    /*
     * Stopped where a real run is stopped: inside the work, with the clone
     * already on disk. Waiting for the engine to announce the install is what
     * makes this deterministic — kill it during `git clone` instead and the
     * removal races a process that is still writing, `git` recreates its own
     * target while unwinding, and the assertion is red once in eight runs for a
     * reason that is not a defect. It is also the truthful case: the runs that
     * left gigabytes behind were minutes into their gates, not milliseconds
     * into a clone.
     */
    const installing = 'await Bun.sleep(20000)';
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let announced = '';
    while (!announced.includes(installing)) {
      const { value, done } = await reader.read();
      if (done)
        throw new Error(
          `the run ended before it installed (exit ${await child.exited}):\n${announced}\n${await diagnostics}`,
        );
      announced += decoder.decode(value, { stream: true });
    }
    /* The state before the event: the thing whose absence is asserted exists. */
    const before = await workspaces();
    expect(before).toHaveLength(1);
    expect(
      await measureDirectoryBytes(path.join(scratchRoot, before[0] ?? '')),
    ).toBeGreaterThan(0);

    child.kill('SIGTERM');
    /* 143 is the signal, not a failure: the run is meant to die of it. */
    expect(await child.exited).toBe(143);

    expect(await workspaces()).toEqual([]);

    /* And the second layer is there for the deaths no handler can observe. */
    await mkdir(path.join(scratchRoot, 'devkit-direct-gates-orphan'), {
      recursive: true,
    });
    const swept = await sweepRunScratch({
      prefix: 'devkit-direct-gates',
      base: scratchRoot,
      graceMs: 0,
      now: () => new Date(Date.now() + 86_400_000),
    });
    expect(swept.map((entry) => path.basename(entry.directory))).toEqual([
      'devkit-direct-gates-orphan',
    ]);
    expect(await workspaces()).toEqual([]);
  }, 180_000);
});
