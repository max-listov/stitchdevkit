import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { git } from '../../../../test/fixtures/git.ts';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../src/engine/command.ts';
import { ReleaseOptionsSchema } from '../src/engine/options-schema.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { syncSource } from '../src/engine/stages/sync.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

describe('topological component builds', () => {
  test('runs ready builds concurrently and waits before the dependent build', async () => {
    const fixture = await createReleaseFixture();
    const scriptsRoot = path.join(fixture.publisherRoot, 'scripts');
    await mkdir(scriptsRoot, { recursive: true });
    const parallelBuild = [
      "import { mkdir } from 'node:fs/promises';",
      'const id = process.argv[2];',
      "if (!id) throw new Error('build id is required');",
      "await mkdir('build-markers', { recursive: true });",
      "await Bun.write('build-markers/' + id + '.started', 'started');",
      "const peer = id === 'left' ? 'right' : 'left';",
      'for (let attempt = 0; attempt < 100; attempt += 1) {',
      "  if (await Bun.file('build-markers/' + peer + '.started').exists()) break;",
      '  await Bun.sleep(10);',
      '}',
      "if (!(await Bun.file('build-markers/' + peer + '.started').exists())) throw new Error('peer did not start concurrently');",
      "await Bun.write('build-markers/' + id + '.done', 'done');",
    ].join('\n');
    await writeFile(path.join(scriptsRoot, 'build-parallel.ts'), parallelBuild);
    await writeFile(
      path.join(scriptsRoot, 'build-final.ts'),
      [
        "if (!(await Bun.file('build-markers/left.done').exists())) throw new Error('left missing');",
        "if (!(await Bun.file('build-markers/right.done').exists())) throw new Error('right missing');",
        "await Bun.write('build-output', 'built');",
      ].join('\n'),
    );
    await runStageCommand({
      command: 'git',
      args: ['add', 'scripts/build-parallel.ts', 'scripts/build-final.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'parallel build fixture'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const fixtureGate = fixture.project.componentCommands?.gates['fixture-gate'];
    if (!fixtureGate) throw new Error('Fixture gate is required');
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'health',
          phase: 'post-activation',
          verify: async () => {
            throw new Error('Build preparation must not run runtime probes');
          },
        },
      ],
      buildCaches: [],
      componentCommands: {
        gates: { 'fixture-gate': fixtureGate },
        builds: {
          final: {
            executable: 'bun',
            args: ['scripts/build-final.ts'],
            dependsOn: ['left', 'right'],
          },
          left: {
            executable: 'bun',
            args: ['scripts/build-parallel.ts', 'left'],
            dependsOn: [],
          },
          right: {
            executable: 'bun',
            args: ['scripts/build-parallel.ts', 'right'],
            dependsOn: [],
          },
        },
      },
    });
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalGates: ['fixture-gate'],
        universalProbes: project.probes.map((probe) => probe.id),
        components: [
          {
            id: 'application',
            inputs: ['**'],
            builds: ['final'],
            outputs: ['build-output'],
            processes: ['fixture-api'],
          },
        ],
      },
      gateDefinitions: project.componentCommands?.gates ?? {},
      buildDefinitions: project.componentCommands?.builds ?? {},
      probeDefinitions: project.probes,
      changedPaths: ['scripts/build-final.ts'],
    });
    expect(plan.builds).toEqual(['final', 'left', 'right']);
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha,
      project,
      plan,
    });
    await syncSource(options);
    await prepareRelease(options);
    const releaseRoot = path.join(fixture.runtimeRoot, 'releases', sha);
    expect(await Bun.file(path.join(releaseRoot, 'build-output')).text()).toBe('built');
  });

  test('completes generation and gates before starting the build DAG', async () => {
    const fixture = await createReleaseFixture();
    const scriptsRoot = path.join(fixture.publisherRoot, 'scripts');
    await mkdir(scriptsRoot, { recursive: true });
    await writeFile(
      path.join(scriptsRoot, 'generate.ts'),
      "await Bun.write('generated.marker', 'generated');\n",
    );
    await writeFile(
      path.join(scriptsRoot, 'gate.ts'),
      [
        "if (!(await Bun.file('generated.marker').exists())) throw new Error('generation must precede gates');",
        "await Bun.write('gate.marker', 'passed');",
      ].join('\n'),
    );
    await writeFile(
      path.join(scriptsRoot, 'build.ts'),
      [
        "if (!(await Bun.file('generated.marker').exists())) throw new Error('generation must precede builds');",
        "if (!(await Bun.file('gate.marker').exists())) throw new Error('gates must precede builds');",
        "await Bun.write('build-output', 'built');",
      ].join('\n'),
    );
    await runStageCommand({
      command: 'git',
      args: ['add', 'scripts/generate.ts', 'scripts/gate.ts', 'scripts/build.ts'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['commit', '-m', 'phase barrier fixture'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    await runStageCommand({
      command: 'git',
      args: ['push', 'origin', 'main'],
      cwd: fixture.publisherRoot,
      descendants: 'terminate-after-leader',
      output: 'operator',
      timeoutMs: STAGE_COMMAND_CEILING_MS,
    });
    const sha = await git(fixture.publisherRoot, 'rev-parse', 'HEAD');
    const project = boundReleaseProject({
      ...fixture.project,
      probes: [
        {
          id: 'health',
          phase: 'post-activation',
          verify: async () => {
            throw new Error('Build preparation must not run runtime probes');
          },
        },
      ],
      buildCaches: [],
      commands: {
        ...fixture.project.commands,
        generate: { executable: 'bun', args: ['scripts/generate.ts'] },
      },
      componentCommands: {
        gates: {
          'fixture-gate': {
            executable: 'bun',
            args: ['scripts/gate.ts'],
            phase: 'prepare',
            dependsOn: [],
          },
        },
        builds: {
          'fixture-build': {
            executable: 'bun',
            args: ['scripts/build.ts'],
            dependsOn: [],
          },
        },
      },
    });
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalGates: ['fixture-gate'],
        universalProbes: project.probes.map((probe) => probe.id),
        components: [
          {
            id: 'application',
            inputs: ['**'],
            builds: ['fixture-build'],
            outputs: ['build-output'],
            processes: ['fixture-api'],
          },
        ],
      },
      gateDefinitions: project.componentCommands?.gates ?? {},
      buildDefinitions: project.componentCommands?.builds ?? {},
      probeDefinitions: project.probes,
      changedPaths: ['scripts/build.ts'],
    });
    const options = ReleaseOptionsSchema.parse({
      ...fixture.options,
      command: 'rehearse',
      sha,
      project,
      plan,
    });
    await syncSource(options);
    await prepareRelease(options);
    const releaseRoot = path.join(fixture.runtimeRoot, 'releases', sha);
    expect(await Bun.file(path.join(releaseRoot, 'build-output')).text()).toBe('built');
  });
});
