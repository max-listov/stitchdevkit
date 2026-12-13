import { describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseGateCommand } from '../src/contract/commands.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { runReleaseEngineCli } from '../src/runner/runner.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { portableProject as declaredProject } from './fixtures/portable-project.ts';

/*
 * The fixture declares `bun run generate` and its trees hold no such script. A gate runs the
 * declared generation before its gates, and these tests are about the order of the gates alone.
 */
const portableProject = {
  ...declaredProject,
  commands: { ...declaredProject.commands, generate: undefined },
};

const tempRoot = temporaryRoots();

describe('topological component gates', () => {
  test('rejects an invalid project gate graph before execution', () => {
    expect(() =>
      boundReleaseProject({
        ...portableProject,
        componentCommands: {
          gates: {
            check: {
              executable: 'bun',
              args: ['run', 'check'],
              phase: 'validate',
              dependsOn: ['missing'],
            },
          },
          builds: {},
        },
      }),
    ).toThrow('Unknown gate dependency');
  });

  test('generates the database client before clean-checkout package checks', async () => {
    const root = await tempRoot('devkit-gate-order-');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/gate.ts'),
      [
        "import { appendFile, mkdir } from 'node:fs/promises';",
        'const id = process.argv[2];',
        "if (!id) throw new Error('gate id is required');",
        "const generated = 'node_modules/@prisma/client/generated';",
        "if (id === 'db-generate') {",
        "  await mkdir('node_modules/@prisma/client', { recursive: true });",
        "  await Bun.write(generated, 'generated');",
        '} else if (!(await Bun.file(generated).exists())) {',
        "  throw new Error('generated client is missing before ' + id);",
        '}',
        "await appendFile('gate-order.log', id + '\\n');",
      ].join('\n'),
    );

    const gates: Record<string, ReleaseGateCommand> = {
      'backend-check': {
        executable: 'bun',
        args: ['scripts/gate.ts', 'backend-check'],
        phase: 'validate',
        dependsOn: ['shared-check'],
      },
      'db-generate': {
        executable: 'bun',
        args: ['scripts/gate.ts', 'db-generate'],
        phase: 'prepare',
        dependsOn: [],
      },
      'db-check': {
        executable: 'bun',
        args: ['scripts/gate.ts', 'db-check'],
        phase: 'validate',
        dependsOn: ['db-generate'],
      },
      'frontend-check': {
        executable: 'bun',
        args: ['scripts/gate.ts', 'frontend-check'],
        phase: 'validate',
        dependsOn: ['shared-check'],
      },
      'shared-check': {
        executable: 'bun',
        args: ['scripts/gate.ts', 'shared-check'],
        phase: 'validate',
        dependsOn: ['db-check'],
      },
    };
    const project = boundReleaseProject({
      ...portableProject,
      runtime: {
        id: 'clean-checkout-runtime',
        async inspect() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
        async assertCurrent() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
      },
      componentCommands: { gates, builds: {} },
    });
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalGates: ['frontend-check', 'backend-check'],
        universalProbes: ['public-web'],
        components: [
          {
            id: 'application',
            inputs: ['**'],
            processes: [],
          },
        ],
      },
      gateDefinitions: gates,
      changedPaths: ['packages/backend/src/index.ts'],
    });

    expect(
      await Bun.file(path.join(root, 'node_modules/@prisma/client/generated')).exists(),
    ).toBeFalse();
    await runReleaseEngineCli(project, root, ['gate', '--plan', JSON.stringify(plan)]);
    const executed = (await Bun.file(path.join(root, 'gate-order.log')).text())
      .trim()
      .split('\n');
    expect(executed.slice(0, 3)).toEqual(['db-generate', 'db-check', 'shared-check']);
    expect(new Set(executed.slice(3))).toEqual(
      new Set(['backend-check', 'frontend-check']),
    );
  });

  test('executes ready gates concurrently before their dependent wave', async () => {
    const root = await tempRoot('devkit-gate-waves-');
    await mkdir(path.join(root, 'scripts'), { recursive: true });
    await writeFile(
      path.join(root, 'scripts/gate.ts'),
      [
        "import { mkdir } from 'node:fs/promises';",
        'const id = process.argv[2];',
        "if (!id) throw new Error('gate id is required');",
        "await mkdir('gate-markers', { recursive: true });",
        "if (id === 'prepare') {",
        "  await Bun.write('gate-markers/prepare.done', 'done');",
        "} else if (id === 'left' || id === 'right') {",
        "  if (!(await Bun.file('gate-markers/prepare.done').exists())) throw new Error('prepare missing');",
        "  await Bun.write('gate-markers/' + id + '.started', 'started');",
        "  const peer = id === 'left' ? 'right' : 'left';",
        '  for (let attempt = 0; attempt < 100; attempt += 1) {',
        "    if (await Bun.file('gate-markers/' + peer + '.started').exists()) break;",
        '    await Bun.sleep(10);',
        '  }',
        "  if (!(await Bun.file('gate-markers/' + peer + '.started').exists())) throw new Error('peer did not start concurrently');",
        "  await Bun.write('gate-markers/' + id + '.done', 'done');",
        "} else if (id === 'final') {",
        "  if (!(await Bun.file('gate-markers/left.done').exists())) throw new Error('left missing');",
        "  if (!(await Bun.file('gate-markers/right.done').exists())) throw new Error('right missing');",
        "  await Bun.write('gate-markers/final.done', 'done');",
        '}',
      ].join('\n'),
    );

    const gates: Record<string, ReleaseGateCommand> = {
      final: {
        executable: 'bun',
        args: ['scripts/gate.ts', 'final'],
        phase: 'validate',
        dependsOn: ['left', 'right'],
      },
      left: {
        executable: 'bun',
        args: ['scripts/gate.ts', 'left'],
        buildResourceLimits: { memoryMb: 256 },
        phase: 'validate',
        dependsOn: ['prepare'],
      },
      prepare: {
        executable: 'bun',
        args: ['scripts/gate.ts', 'prepare'],
        phase: 'prepare',
        dependsOn: [],
      },
      right: {
        executable: 'bun',
        args: ['scripts/gate.ts', 'right'],
        buildResourceLimits: { memoryMb: 256 },
        phase: 'validate',
        dependsOn: ['prepare'],
      },
    };
    const project = boundReleaseProject({
      ...portableProject,
      runtime: {
        id: 'parallel-gate-runtime',
        async inspect() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
        async assertCurrent() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
      },
      componentCommands: { gates, builds: {} },
    });
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalGates: ['final'],
        universalProbes: ['public-web'],
        components: [{ id: 'application', inputs: ['**'], processes: [] }],
      },
      gateDefinitions: gates,
      changedPaths: ['packages/backend/src/index.ts'],
    });

    await runReleaseEngineCli(project, root, ['gate', '--plan', JSON.stringify(plan)]);
    expect(await Bun.file(path.join(root, 'gate-markers/final.done')).text()).toBe(
      'done',
    );
  });

  test('runs bounded commands for a local CLI gate without minting transport evidence', async () => {
    const root = await tempRoot('devkit-local-bounded-gate-');
    await writeFile(path.join(root, 'gate.ts'), "await Bun.write('gate-ran', 'yes');\n");
    const project = boundReleaseProject({
      ...portableProject,
      runtime: {
        id: 'local-bounded-gate-runtime',
        async inspect() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
        async assertCurrent() {
          return { name: 'bun', version: Bun.version, lockfileSha256: '0'.repeat(64) };
        },
      },
      commands: {
        ...portableProject.commands,
        gates: {
          executable: 'bun',
          args: ['gate.ts'],
          buildResourceLimits: { memoryMb: 256 },
        },
      },
    });

    await runReleaseEngineCli(project, root, ['gate']);
    expect(await Bun.file(path.join(root, 'gate-ran')).text()).toBe('yes');

    await rm(path.join(root, 'gate-ran'));
    const evidence = path.join(root, 'gate-evidence.json');
    // An undeclared monolithic gate belongs to the target and cannot mint source evidence.
    await runReleaseEngineCli(project, root, ['gate', '--evidence-out', evidence]);
    expect(await Bun.file(path.join(root, 'gate-ran')).exists()).toBeFalse();
    expect(await Bun.file(evidence).exists()).toBeFalse();
    const gates: Record<string, ReleaseGateCommand> = {
      'source-check': {
        ...project.commands.gates,
        phase: 'validate',
        dependsOn: [],
        execution: 'source',
      },
    };
    const sourceProject = boundReleaseProject({
      ...project,
      componentCommands: { gates, builds: {} },
    });
    const plan = planComponentRelease({
      graph: {
        schemaVersion: 2,
        universalGates: ['source-check'],
        universalProbes: ['public-web'],
        components: [{ id: 'application', inputs: ['**'], processes: [] }],
      },
      gateDefinitions: gates,
      changedPaths: ['gate.ts'],
    });
    await expect(
      runReleaseEngineCli(sourceProject, root, [
        'gate',
        '--plan',
        JSON.stringify(plan),
        '--evidence-out',
        evidence,
      ]),
    ).rejects.toThrow('Transport gate evidence requires a hosted runner');
    // A local source check can run; it cannot become transferable hosted evidence.
    expect(await Bun.file(path.join(root, 'gate-ran')).text()).toBe('yes');
    expect(await Bun.file(evidence).exists()).toBeFalse();
  });
});
