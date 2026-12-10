import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runLocalBuildResourceCheck } from '../src/build/build-resource-context.ts';
import type { ReleaseCommand } from '../src/contract/command-schema.ts';
import { resolveReleaseCommand } from '../src/contract/environment.ts';
import { STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runCommandWithWitness } from '../src/engine/command-satisfaction.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { runReleaseGateBatches } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

async function fixture() {
  const fixture = await createReleaseFixture();
  const counter = path.join(fixture.root, 'gate-runs.log');
  await writeFile(counter, '');
  const command = {
    executable: process.execPath,
    args: [
      '-e',
      `await Bun.write(${JSON.stringify(counter)},(await Bun.file(${JSON.stringify(counter)}).text())+'run\\n');`,
    ],
  };
  return {
    ...fixture,
    counter,
    command,
    project: boundReleaseProject({
      ...fixture.project,
      commands: { ...fixture.project.commands, gates: command },
    }),
  };
}

/** The witness of one execution of a declared command on this candidate. */
function witnessOf(root: string, command: ReleaseCommand) {
  return runCommandWithWitness({
    ...resolveReleaseCommand(root, command),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
}

describe('gate command satisfaction', () => {
  test('successful same candidate invocation earns the planned id without repeating the command', async () => {
    const f = await fixture();
    const witness = await witnessOf(f.root, f.command);
    expect(
      await runReleaseGateBatches({
        project: f.project,
        projectRoot: f.root,
        alreadyExecuted: [witness],
      }),
    ).toEqual(['project-gate']);
    expect(await readFile(f.counter, 'utf8')).toBe('run\n');
    await runReleaseGateBatches({ project: f.project, projectRoot: f.root });
    expect(await readFile(f.counter, 'utf8')).toBe('run\nrun\n');
  });

  test('arguments, cwd, resource limits and resource class are distinct invocations', async () => {
    const f = await fixture();
    await mkdir(path.join(f.root, 'other'));
    const variants: ReleaseCommand[] = [
      { ...f.command, args: [...f.command.args, 'different'] },
      { ...f.command, cwd: 'other' },
      { ...f.command, buildResourceLimits: { memoryMb: 256 } },
    ];
    const witness = await witnessOf(f.root, f.command);
    await runLocalBuildResourceCheck(async () => {
      for (const gates of variants) {
        const project = boundReleaseProject({
          ...f.project,
          commands: { ...f.project.commands, gates },
        });
        await runReleaseGateBatches({
          project,
          projectRoot: f.root,
          alreadyExecuted: [witness],
        });
      }
    });
    expect((await readFile(f.counter, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      4,
    );
    const classProject = boundReleaseProject({
      ...f.project,
      commands: {
        ...f.project.commands,
        gates: { ...f.command, buildResourceClass: 'other' },
      },
    });
    await expect(
      runLocalBuildResourceCheck(() =>
        runReleaseGateBatches({
          project: classProject,
          projectRoot: f.root,
          alreadyExecuted: [witness],
        }),
      ),
    ).rejects.toThrow('Release gate wave');
    expect((await readFile(f.counter, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      4,
    );
  });

  test('changed effective environment and another candidate do not share satisfaction', async () => {
    const f = await fixture();
    const witness = await runCommandWithWitness({
      ...resolveReleaseCommand(f.root, f.command),
      env: { DEVKIT_GENERATE_TEST: 'before' },
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runReleaseGateBatches({
      project: f.project,
      projectRoot: f.root,
      env: { DEVKIT_GENERATE_TEST: 'after' },
      alreadyExecuted: [witness],
    });
    const other = await createReleaseFixture();
    await runReleaseGateBatches({
      project: f.project,
      projectRoot: other.root,
      env: { DEVKIT_GENERATE_TEST: 'before' },
      alreadyExecuted: [witness],
    });
    expect((await readFile(f.counter, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      3,
    );
  });

  test('failed commands and object-literal witnesses cannot mint gate satisfaction', async () => {
    const f = await fixture();
    await expect(
      runCommandWithWitness({
        ...resolveReleaseCommand(f.root, f.command),
        args: ['-e', 'process.exit(23)'],
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    ).rejects.toThrow('23');
    const issued = await witnessOf(f.root, f.command);
    await runReleaseGateBatches({
      project: f.project,
      projectRoot: f.root,
      alreadyExecuted: [{ digest: issued.digest }],
    });
    expect(await readFile(f.counter, 'utf8')).toBe('run\nrun\n');
  });

  test('isolated same-bench timing compares duplicate execution with earned satisfaction', async () => {
    const f = await fixture();
    const command = {
      ...f.command,
      args: ['-e', `await Bun.sleep(60); ${f.command.args[1]}`],
    };
    const project = boundReleaseProject({
      ...f.project,
      commands: { ...f.project.commands, gates: command },
    });
    const before = performance.now();
    await witnessOf(f.root, command);
    await runReleaseGateBatches({ project, projectRoot: f.root });
    const duplicateMs = performance.now() - before;
    const after = performance.now();
    const witness = await witnessOf(f.root, command);
    await runReleaseGateBatches({
      project,
      projectRoot: f.root,
      alreadyExecuted: [witness],
    });
    const satisfiedMs = performance.now() - after;
    expect((await readFile(f.counter, 'utf8')).split('\n').filter(Boolean)).toHaveLength(
      3,
    );
    console.log(
      JSON.stringify({
        qualification: 'isolated-command-count-and-critical-path',
        sha: f.sha,
        bunVersion: Bun.version,
        cache: 'unchanged-no-install',
        duplicate: { executions: 2, durationMs: duplicateMs },
        satisfied: { executions: 1, durationMs: satisfiedMs },
        productionConsumerTiming: 'not-measured',
      }),
    );
  });
});

test('an intervening prerequisite wave revokes generate satisfaction', async () => {
  const f = await fixture();
  const inputFile = path.join(f.root, 'generation-input.txt');
  const outputFile = path.join(f.root, 'generated.txt');
  await writeFile(inputFile, 'before');
  const generate = {
    executable: process.execPath,
    args: [
      '-e',
      `await Bun.write(${JSON.stringify(outputFile)},await Bun.file(${JSON.stringify(inputFile)}).text()); await Bun.write(${JSON.stringify(f.counter)},(await Bun.file(${JSON.stringify(f.counter)}).text())+'run\\n');`,
    ],
  };
  const witness = await witnessOf(f.root, generate);
  const project = boundReleaseProject({
    ...f.project,
    componentCommands: {
      gates: {
        mutate: {
          executable: process.execPath,
          args: ['-e', `await Bun.write(${JSON.stringify(inputFile)},'after')`],
          phase: 'validate',
          dependsOn: [],
        },
        generate: { ...generate, phase: 'validate', dependsOn: ['mutate'] },
      },
      builds: {},
    },
  });
  const plan = { ...f.options.plan, gates: ['mutate', 'generate'] };
  // The fixture's canonical full plan supplies the remaining contract fields.
  const parsedPlan = ComponentReleasePlanSchema.parse(plan);
  await runReleaseGateBatches({
    project,
    projectRoot: f.root,
    plan: parsedPlan,
    alreadyExecuted: [witness],
  });
  expect(await readFile(outputFile, 'utf8')).toBe('after');
  expect(await readFile(f.counter, 'utf8')).toBe('run\nrun\n');
});
