import { expect, test } from 'bun:test';
import path from 'node:path';
import { acquireRunScratch } from 'stitchdevkit';
import { executeEveryReleaseGate, executeReleaseGates } from '../src/index.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { releaseGateDeclarationDigest } from '../src/plan/gate-execution.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject } from './fixtures/portable-project.ts';

const command = {
  executable: process.execPath,
  args: ['-e', 'throw new Error("gate-executed-negative-control")'],
};
const project = boundReleaseProject({
  ...portableProject,
  commands: { ...portableProject.commands, gates: command },
});
const input = { project, projectRoot: import.meta.dir };

test('public executors cannot turn caller assertions into an executed witness', async () => {
  for (const execute of [executeReleaseGates, executeEveryReleaseGate]) {
    await expect(execute(input)).rejects.toThrow('Release gate wave');
    const forgedCommands = { ...input, alreadyExecuted: [command] };
    const forgedPrerequisites = { ...input, completedGates: ['missing'] };
    await expect(execute(forgedCommands)).rejects.toThrow('unproven command');
    await expect(execute(forgedPrerequisites)).rejects.toThrow('unproven command');
    const succeeded = boundReleaseProject({
      ...project,
      commands: {
        ...project.commands,
        gates: {
          executable: process.execPath,
          args: ['-e', 'console.log("gate-positive-control")'],
        },
      },
    });
    expect((await execute({ ...input, project: succeeded })).gates).toEqual([
      'project-gate',
    ]);
  }
});

test('issued gate evidence describes the captured executed declaration despite caller mutation', async () => {
  for (const execute of [executeReleaseGates, executeEveryReleaseGate]) {
    const owner = await acquireRunScratch({ prefix: 'gate-declaration-capture' });
    try {
      const marker = path.join(owner.root, 'executed.txt');
      const declared = boundReleaseProject({
        ...portableProject,
        commands: {
          ...portableProject.commands,
          gates: {
            executable: process.execPath,
            args: [
              '-e',
              `await Bun.sleep(80); await Bun.write(${JSON.stringify(marker)}, 'original executed')`,
            ],
          },
        },
      });
      const executedDigest = releaseGateDeclarationDigest(declared);
      const pending = execute({ project: declared, projectRoot: owner.root });
      // sleeps: lets the gate begin executing before its declaration is mutated underneath it.
      await Bun.sleep(10);
      declared.commands.gates.args = ['-e', 'throw new Error("mutated-unexecuted-gate")'];
      const evidence = await pending;
      expect(await Bun.file(marker).text()).toBe('original executed');
      expect(evidence.declarationDigest).toBe(executedDigest);
      expect(evidence.declarationDigest).not.toBe(releaseGateDeclarationDigest(declared));
      await expect(
        execute({ project: declared, projectRoot: owner.root }),
      ).rejects.toThrow('Release gate wave');
    } finally {
      await owner.release();
    }
  }
});

test('captured gate waves keep command arguments, env and selected IDs when callers mutate inputs', async () => {
  const owner = await acquireRunScratch({ prefix: 'gate-wave-capture' });
  try {
    const marker = path.join(owner.root, 'executed.txt');
    const declared = boundReleaseProject({
      ...portableProject,
      componentCommands: {
        gates: {
          first: {
            executable: process.execPath,
            args: ['-e', 'await Bun.sleep(80)'],
            phase: 'validate',
            dependsOn: [],
          },
          second: {
            executable: process.execPath,
            args: [
              '-e',
              `await Bun.write(${JSON.stringify(marker)}, Bun.env.GATE_CAPTURE_VALUE)`,
            ],
            phase: 'validate',
            dependsOn: ['first'],
          },
        },
        builds: {},
      },
    });
    const plan = ComponentReleasePlanSchema.parse({
      schemaVersion: 5,
      kind: 'full',
      reason: 'captured gate fixture',
      changedPaths: [],
      adoptionPaths: [],
      controlPlanePaths: [],
      components: [],
      gates: ['first', 'second'],
      builds: [],
      outputs: [],
      reusedOutputs: [],
      processes: [],
      processOutputs: {},
      probes: [],
      databaseImpact: false,
    });
    const env = { GATE_CAPTURE_VALUE: 'original environment' };
    const digest = releaseGateDeclarationDigest(declared);
    const pending = executeReleaseGates({
      project: declared,
      projectRoot: owner.root,
      plan,
      env,
    });
    // sleeps: lets the gate begin executing before its declaration is mutated underneath it.
    await Bun.sleep(10);
    env.GATE_CAPTURE_VALUE = 'mutated environment';
    plan.gates.splice(0, plan.gates.length, 'first');
    const second = declared.componentCommands?.gates.second;
    if (!second) throw new Error('fixture second gate missing');
    second.args = ['-e', 'throw new Error("mutated-second-wave")'];
    const evidence = await pending;
    expect(await Bun.file(marker).text()).toBe('original environment');
    expect(evidence.gates).toEqual(['first', 'second']);
    expect(evidence.declarationDigest).toBe(digest);
    expect(evidence.declarationDigest).not.toBe(releaseGateDeclarationDigest(declared));
  } finally {
    await owner.release();
  }
});
