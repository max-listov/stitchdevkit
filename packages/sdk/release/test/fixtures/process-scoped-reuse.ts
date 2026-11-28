import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../../test/fixtures/git.ts';
import type { ReleaseProcessSupervisor } from '../../src/contract/adapters.ts';
import { defineReleaseProject } from '../../src/contract/project.ts';
import { ReleaseOptionsSchema } from '../../src/engine/options-schema.ts';
import {
  ComponentGraphSchema,
  planComponentRelease,
} from '../../src/plan/component-plan.ts';
import { ProcessActivationFailure } from '../../src/process/process-activation.ts';
import type {
  ReleaseProcessAction,
  ReleaseProcessSnapshot,
} from '../../src/process/process-binding.ts';
import { createReleaseFixture } from '../project-fixture.ts';

export async function createProcessScopedFixture(input: { names?: string[] } = {}) {
  const base = await createReleaseFixture({ retainedReleases: 2 });
  const names = input.names ?? ['backend', 'tma', 'web'];
  const launcher = 'scripts/release/next-start.ts';
  await Bun.write(
    path.join(base.publisherRoot, launcher),
    "console.log('launcher S0');\n",
  );
  for (const name of names)
    await Bun.write(
      path.join(base.publisherRoot, `scripts/build-${name}.ts`),
      `await Bun.write('out/${name}', '${name}');\n`,
    );
  await appendFile(path.join(base.publisherRoot, '.gitignore'), 'out/\n');
  await git(
    base.publisherRoot,
    'add',
    '.gitignore',
    ...names.map((name) => `scripts/build-${name}.ts`),
    launcher,
  );
  await git(base.publisherRoot, 'commit', '-m', 'fixture shared launcher');
  await git(base.publisherRoot, 'push', 'origin', 'main');
  const sha = await git(base.publisherRoot, 'rev-parse', 'HEAD');
  const commands = base.project.componentCommands;
  if (!commands) throw new Error('missing fixture commands');
  let snapshots: Record<string, ReleaseProcessSnapshot> = {};
  let sequence = 10;
  let fail = false;
  const supervisor: ReleaseProcessSupervisor = {
    id: 'process-scoped-fixture',
    capabilities: { targetBindingHandoff: true },
    inspect: async () => snapshots,
    plan: async (_context, input) =>
      Object.fromEntries(
        names.map((name) => [
          name,
          input.selectedProcesses.includes(name)
            ? { action: 'reconcile', reason: 'target-binding-change' }
            : { action: 'skip', reason: 'unselected' },
        ]),
      ),
    activate: async (_context, input) => {
      const after = { ...snapshots };
      const actions: Record<string, ReleaseProcessAction> = {};
      for (const name of names) {
        const binding = input.bindings[name];
        if (!binding) throw new Error(`missing binding ${name}`);
        actions[name] = input.selectedProcesses.includes(name) ? 'reconcile' : 'skip';
        if (actions[name] === 'skip') continue;
        sequence++;
        after[name] = {
          pid: sequence,
          restartCount: sequence,
          startedAt: sequence,
          startTime: {
            status: 'known',
            value: sequence,
            domain: 'unix-epoch',
            unit: 'milliseconds',
          },
          status: 'online',
          cwd: binding.releaseRoot,
          executable: path.join(
            binding.releaseRoot,
            name === 'backend' || name === 'worker' ? `out/${name}` : launcher,
          ),
          releaseSha: binding.sha,
          releaseRoot: binding.releaseRoot,
          definitionCanonical: true,
        };
      }
      snapshots = after;
      if (fail) {
        fail = false;
        throw new ProcessActivationFailure('fixture partial activation failure', {
          actions,
          after,
          observation: 'complete',
        });
      }
      if (!input.sameRelease) await input.switchCurrent();
      return { actions, after, observation: 'complete', interruptionMs: 0 };
    },
    assertHealthy: async () => {},
  };
  const firstProcess = base.project.processes[0];
  if (!firstProcess) throw new Error('missing base process');
  const project = defineReleaseProject({
    ...base.project,
    database: undefined,
    buildCaches: [],
    processSupervisor: supervisor,
    probes: [
      {
        id: 'health',
        phase: 'post-activation',
        verify: async () => {
          if (names.some((name) => snapshots[name]?.status !== 'online'))
            throw new Error('fixture is not ready');
        },
      },
    ],
    processes: names.map((name) => ({
      ...firstProcess,
      name,
      executable: name === 'backend' || name === 'worker' ? `out/${name}` : launcher,
      outputs:
        name === 'backend' || name === 'worker'
          ? [`out/${name}`]
          : [`out/${name}`, launcher],
      logs: {
        out: `logs/${name}-out.log`,
        error: `logs/${name}-error.log`,
        combined: `logs/${name}-combined.log`,
      },
    })),
    componentCommands: {
      gates: commands.gates,
      builds: Object.fromEntries(
        names.map((name) => [
          `${name}-build`,
          { executable: 'bun', args: [`scripts/build-${name}.ts`] },
        ]),
      ),
    },
  });
  const graph = ComponentGraphSchema.parse({
    schemaVersion: 2,
    universalGates: ['fixture-gate'],
    universalProbes: ['health'],
    components: names.map((name) => ({
      id: name,
      inputs: [
        `packages/${name}/**`,
        ...(name === 'backend' || name === 'worker' ? [] : [launcher]),
      ],
      builds: [`${name}-build`],
      outputs:
        name === 'backend' || name === 'worker'
          ? [`out/${name}`]
          : [`out/${name}`, launcher],
      processes: [name],
    })),
  });
  const plan = (requestedComponents?: string[]) =>
    planComponentRelease({
      graph,
      gateDefinitions: project.componentCommands?.gates ?? {},
      buildDefinitions: project.componentCommands?.builds ?? {},
      changedPaths: [],
      ...(requestedComponents ? { requestedComponents } : { forceFull: true }),
    });
  const options = ReleaseOptionsSchema.parse({
    ...base.options,
    sha,
    project,
    processMode: 'supervisor',
    plan: plan(),
  });
  return {
    base,
    project,
    graph,
    options,
    plan,
    launcher,
    snapshot: () => structuredClone(snapshots),
    fail: () => {
      fail = true;
    },
  };
}
