import { expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../src/engine/command.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';
import { executeDirectSourceGateRun } from '../src/transports/direct-gate-evidence.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createLoopbackDeployFixture } from './fixtures/loopback-host.ts';

const tempRoot = temporaryRoots();

const planOf = (kind: 'full' | 'selective') =>
  ComponentReleasePlanSchema.parse({
    schemaVersion: 5,
    kind,
    reason: 'a source gate with a tool cache',
    changedPaths: ['package.json'],
    adoptionPaths: [],
    controlPlanePaths: [],
    components: ['fixture'],
    gates: ['typecheck'],
    builds: [],
    outputs: [],
    reusedOutputs: [],
    processes: [],
    processOutputs: {},
    probes: [],
    databaseImpact: false,
  });

/*
 * A source gate runs in a fresh clone for every release, so a tool's incremental state never
 * outlived one run: measured on one consumer, a type check of 79.4 s and 6.7 GiB where 5.5 s and
 * 1.1 GiB were enough with its build info. The gate here stands for that tool: it says whether it
 * found its state, and leaves the state behind.
 */
test('the second release finds the tool cache the first one left; a changed key file and a full plan run cold', async () => {
  const fixture = await createLoopbackDeployFixture();
  const stateRoot = path.join(await tempRoot('devkit-source-gate-cache-'), 'state');
  const verdicts = path.join(await tempRoot('devkit-source-gate-verdicts-'), 'verdicts');
  await writeFile(verdicts, '');
  const project = boundReleaseProject({
    ...fixture.config.project,
    stateDirectories: [...fixture.config.project.stateDirectories, 'gate-cache'],
    commands: {
      ...fixture.config.project.commands,
      install: { executable: 'bun', args: ['-e', ''] },
      generate: undefined,
    },
    gateCaches: [
      {
        id: 'tool-state',
        gate: 'typecheck',
        candidatePath: '.tool-cache',
        statePath: 'gate-cache/typecheck',
        keyFiles: ['tool.config.json'],
      },
    ],
    componentCommands: {
      gates: {
        typecheck: {
          executable: 'bun',
          args: [
            '-e',
            `const warm=await Bun.file('.tool-cache/state').exists();require('node:fs').appendFileSync(${JSON.stringify(verdicts)},warm?'warm\\n':'cold\\n');await Bun.write('.tool-cache/state','incremental');`,
          ],
          phase: 'validate',
          dependsOn: [],
          execution: 'source',
        },
      },
      builds: {},
    },
  });
  const git = (args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: fixture.projectRoot,
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    });
  const commit = async (config: string) => {
    await writeFile(path.join(fixture.projectRoot, 'tool.config.json'), config);
    await git(['add', 'tool.config.json']);
    await git([
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'tool config',
    ]);
    return (await git(['rev-parse', 'HEAD'])).stdout.trim();
  };
  const release = async (sha: string, kind: 'full' | 'selective' = 'selective') => {
    const run = await executeDirectSourceGateRun({
      project,
      projectRoot: fixture.projectRoot,
      sha,
      plan: planOf(kind),
      stateRoot,
      runId: 'fixture-run',
    });
    return run?.timing.operations?.find(
      (operation) => operation.id === 'gate-cache-restore',
    )?.detail;
  };
  const first = await commit('{"strict":true}');
  expect(await release(first)).toBe('tool-state cold');
  expect(await release(first)).toBe('tool-state warm');
  expect(await release(first, 'full')).toBe(
    'tool-state cold (a full plan is proven from scratch)',
  );
  expect(await release(await commit('{"strict":false}'))).toBe('tool-state cold');
  expect((await readFile(verdicts, 'utf8')).trim().split('\n')).toEqual([
    'cold',
    'warm',
    'cold',
    'cold',
  ]);
}, 240_000);
