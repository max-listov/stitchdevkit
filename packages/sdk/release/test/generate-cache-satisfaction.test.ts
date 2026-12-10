import { expect, test } from 'bun:test';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveReleaseCommand } from '../src/contract/environment.ts';
import { STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { runCommandWithWitness } from '../src/engine/command-satisfaction.ts';
import { saveGateCaches } from '../src/engine/gate-cache.ts';
import { createReleaseLayout } from '../src/engine/layout.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { gateReleaseSources } from '../src/engine/stages/prepare-source-gates.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

test('actual gate-cache restoration revokes a prior successful generate witness', async () => {
  const f = await createReleaseFixture();
  const counter = path.join(f.root, 'cache-generate-count');
  await writeFile(counter, '');
  const generate = {
    executable: process.execPath,
    args: [
      '-e',
      `await Bun.write('generated.txt','fresh'); await Bun.write(${JSON.stringify(counter)},(await Bun.file(${JSON.stringify(counter)}).text())+'run\\n');`,
    ],
  };
  const project = boundReleaseProject({
    ...f.project,
    stateDirectories: [...f.project.stateDirectories, 'gate-cache'],
    commands: { ...f.project.commands, generate },
    componentCommands: {
      builds: f.project.componentCommands?.builds ?? {},
      gates: { 'fixture-gate': { ...generate, phase: 'validate', dependsOn: [] } },
    },
    gateCaches: [
      {
        id: 'generated-cache',
        gate: 'fixture-gate',
        candidatePath: 'generated.txt',
        statePath: 'gate-cache/generated',
        keyFiles: ['package.json'],
      },
    ],
  });
  const options = ReleaseOptionsSchema.parse({
    ...f.options,
    project,
    plan: { ...f.options.plan, kind: 'selective' },
  });
  const layout = createReleaseLayout(options);
  await mkdir(path.dirname(layout.releaseRoot), { recursive: true });
  await cp(f.publisherRoot, layout.releaseRoot, { recursive: true });
  await writeFile(path.join(layout.releaseRoot, 'generated.txt'), 'old-cache');
  await saveGateCaches({
    project,
    releaseRoot: layout.releaseRoot,
    stateRoot: layout.stateRoot,
    runnerSha256: options.runnerSha256,
  });
  const generated = await runCommandWithWitness({
    ...resolveReleaseCommand(layout.releaseRoot, generate),
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  const result = await gateReleaseSources({
    options,
    layout,
    installed: {
      releaseEnvironment: {},
      coldPrepare: true,
      generated,
      prepareCache: null,
      releaseInventoryOperation: null,
      prebuilt: null,
    },
    operations: [],
    measure: async (_id, action) => action(),
  });
  expect(result.gateCaches).toEqual([{ id: 'generated-cache', hit: true }]);
  expect(await readFile(counter, 'utf8')).toBe('run\nrun\n');
}, 120_000);
