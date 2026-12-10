import { describe, expect, test } from 'bun:test';
import {
  runStageCommand,
  STAGE_COMMAND_CEILING_MS,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { executeDirectSourceGateRun } from '../src/transports/direct-gate-evidence.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

/*
 * The node runs `generate` before any gate. The source bench did not, so a gate
 * that imports generated code — a Prisma client, a workspace package `generate`
 * builds — passed on the node and failed on the bench with "has no exported
 * member". Measured on two consumers' fresh clones before this change: every
 * typecheck red; after generating, green. The bench now prepares the tree the
 * way the node does.
 */

const plan = ComponentReleasePlanSchema.parse({
  schemaVersion: 5,
  kind: 'full',
  reason: 'source bench generates',
  changedPaths: ['package.json'],
  adoptionPaths: [],
  controlPlanePaths: [],
  components: ['fixture'],
  gates: ['needs-generated'],
  builds: [],
  outputs: [],
  reusedOutputs: [],
  processes: [],
  processOutputs: {},
  probes: [],
  databaseImpact: false,
});

const limits = { buildResourceLimits: { memoryMb: 128 } };

async function run(generate: boolean, limited = false) {
  const fixture = await createLoopbackDeployFixture();
  const project = boundReleaseProject({
    ...fixture.config.project,
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''], ...(limited ? limits : {}) },
      ...(generate
        ? {
            generate: {
              executable: 'bun',
              args: ['-e', "await Bun.write('generated.txt', 'client')"],
              ...(limited ? limits : {}),
            },
          }
        : { generate: undefined }),
    },
    componentCommands: {
      gates: {
        'needs-generated': {
          executable: 'bun',
          args: [
            '-e',
            "if (!(await Bun.file('generated.txt').exists())) process.exit(3)",
          ],
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
          ...(limited ? limits : {}),
        },
      },
      builds: {},
    },
  });
  const sha = (
    await runStageCommand({
      command: 'git',
      args: ['rev-parse', 'HEAD'],
      cwd: fixture.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout.trim();
  return executeDirectSourceGateRun({
    project,
    projectRoot: fixture.projectRoot,
    stateRoot: fixture.operatorStateRoot,
    runId: 'fixture-run',
    sha,
    plan,
  });
}

describe('a source gate sees the tree the node would see', () => {
  test('the declared generate runs before the source gates', async () => {
    const result = await run(true);
    expect(result?.gates.length).toBeGreaterThan(0);
  }, 120_000);

  test('negative control: without generate the same gate fails on the bench', async () => {
    await expect(run(false)).rejects.toThrow();
  }, 120_000);

  /*
   * The bench is the operator's machine: no node admits its builds. A project
   * whose install, generate and gates declare `buildResourceLimits` was refused
   * there with `build-resource-limits-requires-enforcement-context` — the first
   * release to put such a project's gates on the bench failed before a gate ran.
   */
  test('commands that declare resource limits run on the bench, reported not enforced', async () => {
    const result = await run(true, true);
    expect(result?.gates.length).toBeGreaterThan(0);
  }, 120_000);

  test('negative control: the same limited command outside the bench is still refused', async () => {
    await expect(
      runStageCommand({
        command: 'bun',
        args: ['-e', ''],
        cwd: process.cwd(),
        ...limits,
        descendants: 'terminate-after-leader',
        output: 'operator',
        timeoutMs: STAGE_COMMAND_CEILING_MS,
      }),
    ).rejects.toThrow('build-resource-limits-requires-enforcement-context');
  });
});

test('same successful generate command is satisfied once; different resource limits execute again', async () => {
  const fixture = await createLoopbackDeployFixture();
  const marker = `${fixture.root}/generate-count`;
  const command = {
    executable: 'bun',
    args: [
      '-e',
      `const file=${JSON.stringify(marker)}; await Bun.write(file, (await Bun.file(file).exists() ? await Bun.file(file).text() : '')+'run\\n')`,
    ],
    buildResourceLimits: { memoryMb: 128 },
  };
  const project = boundReleaseProject({
    ...fixture.config.project,
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''] },
      generate: command,
    },
    componentCommands: {
      gates: {
        'needs-generated': {
          ...command,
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
    sha: fixture.sha,
    plan,
  });
  expect(run?.gates).toEqual(['needs-generated']);
  expect(await Bun.file(marker).text()).toBe('run\n');
  const different = boundReleaseProject({
    ...project,
    componentCommands: {
      ...project.componentCommands,
      gates: {
        'needs-generated': {
          ...project.componentCommands?.gates['needs-generated'],
          ...command,
          buildResourceLimits: { memoryMb: 256 },
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
        },
      },
      builds: {},
    },
  });
  await executeDirectSourceGateRun({
    project: different,
    projectRoot: fixture.projectRoot,
    stateRoot: fixture.operatorStateRoot,
    runId: 'fixture-run',
    sha: fixture.sha,
    plan,
  });
  expect(await Bun.file(marker).text()).toBe('run\nrun\nrun\n');
}, 120_000);

test('runtime assertion settles ambient environment before generation and gate satisfaction', async () => {
  const fixture = await createLoopbackDeployFixture();
  const marker = `${fixture.root}/generate-environments`;
  const name = 'DEVKIT_GENERATE_SATISFACTION_CONTROL';
  const previous = Bun.env[name];
  Bun.env[name] = 'generate';
  const command = {
    executable: 'bun',
    args: [
      '-e',
      `const p=${JSON.stringify(marker)}; await Bun.write(p,(await Bun.file(p).exists()?await Bun.file(p).text():'')+Bun.env.${name}+'\\n')`,
    ],
  };
  const project = boundReleaseProject({
    ...fixture.config.project,
    runtime: {
      ...fixture.config.project.runtime,
      assertCurrent: async (root) => {
        Bun.env[name] = 'gate';
        return fixture.config.project.runtime.assertCurrent(root);
      },
    },
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''] },
      generate: command,
    },
    componentCommands: {
      gates: {
        'needs-generated': {
          ...command,
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
        },
      },
      builds: {},
    },
  });
  try {
    const result = await executeDirectSourceGateRun({
      project,
      projectRoot: fixture.projectRoot,
      stateRoot: fixture.operatorStateRoot,
      runId: 'fixture-run',
      sha: fixture.sha,
      plan,
    });
    expect(result?.gates).toEqual(['needs-generated']);
    expect(await Bun.file(marker).text()).toBe('gate\n');
  } finally {
    if (previous === undefined) delete Bun.env[name];
    else Bun.env[name] = previous;
  }
}, 120_000);

test('failed direct generate never yields a successful gate receipt', async () => {
  const fixture = await createLoopbackDeployFixture();
  const marker = `${fixture.root}/failed-generate-gate`;
  const project = boundReleaseProject({
    ...fixture.config.project,
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''] },
      generate: { executable: 'bun', args: ['-e', 'process.exit(37)'] },
    },
    componentCommands: {
      gates: {
        'needs-generated': {
          executable: 'bun',
          args: ['-e', `await Bun.write(${JSON.stringify(marker)},'gate')`],
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
        },
      },
      builds: {},
    },
  });
  await expect(
    executeDirectSourceGateRun({
      project,
      projectRoot: fixture.projectRoot,
      stateRoot: fixture.operatorStateRoot,
      runId: 'fixture-run',
      sha: fixture.sha,
      plan,
    }),
  ).rejects.toThrow('37');
  expect(await Bun.file(marker).exists()).toBeFalse();
}, 120_000);

test('runtime callback input-file mutation completes before the successful generate witness', async () => {
  const fixture = await createLoopbackDeployFixture();
  const marker = `${fixture.root}/runtime-generation-count`;
  let hookSawGenerate = false;
  const command = {
    executable: 'bun',
    args: [
      '-e',
      `await Bun.write('generated.txt',await Bun.file('generation-input.txt').text()); await Bun.write(${JSON.stringify(marker)},(await Bun.file(${JSON.stringify(marker)}).exists()?await Bun.file(${JSON.stringify(marker)}).text():'')+await Bun.file('generated.txt').text()+'\\n')`,
    ],
  };
  const project = boundReleaseProject({
    ...fixture.config.project,
    runtime: {
      ...fixture.config.project.runtime,
      assertCurrent: async (root) => {
        hookSawGenerate = await Bun.file(marker).exists();
        await Bun.write(`${root}/generation-input.txt`, 'runtime-approved-input');
        return fixture.config.project.runtime.assertCurrent(root);
      },
    },
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''] },
      generate: command,
    },
    componentCommands: {
      gates: {
        'needs-generated': {
          ...command,
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
        },
      },
      builds: {},
    },
  });
  const result = await executeDirectSourceGateRun({
    project,
    projectRoot: fixture.projectRoot,
    stateRoot: fixture.operatorStateRoot,
    runId: 'fixture-run',
    sha: fixture.sha,
    plan,
  });
  expect(hookSawGenerate).toBeFalse();
  expect(result?.gates).toEqual(['needs-generated']);
  expect(await Bun.file(marker).text()).toBe('runtime-approved-input\n');
}, 120_000);
