import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunApiRole, nextAppRole } from '../src/managed-application/role-presets.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';
import { executeReleaseGates } from '../src/plan/gate-execution.ts';
import { boundManagedApplicationRelease } from './fixtures/bound-release-project.ts';

const tempRoot = temporaryRoots();

async function writePackage(directory: string, scripts: Record<string, string>) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'package.json'),
    `${JSON.stringify({ name: path.basename(directory), private: true, scripts }, null, 2)}\n`,
  );
}

describe('a selective per-role release executes the gates its plan selects', () => {
  test('the application gates run once, the changed role gates once, the unchanged role gates never', async () => {
    const root = await tempRoot('per-role-selective-execution-');
    const log = path.join(root, 'invocations.log');
    const recorder = path.join(root, 'record.ts');
    await writeFile(
      recorder,
      `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`,
    );
    const record = (step: string) => `bun ${recorder} ${step}`;
    await writePackage(root, {
      check: record('app-check'),
      test: record('app-test'),
      lifecycle: record('app-lifecycle'),
      build: record('app-build'),
    });
    for (const role of ['api', 'web'])
      await writePackage(path.join(root, 'apps', role), {
        check: record(`${role}-check`),
        test: record(`${role}-test`),
        build: record(`${role}-build`),
      });

    const made = boundManagedApplicationRelease({
      application: {
        id: 'app',
        scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        runtime: {
          runtimeRoot: '/srv/app',
          environmentFile: '/etc/app/env',
          launcher: '/usr/local/bin/bun',
          user: 'app',
          group: 'app',
        },
        roles: [
          bunApiRole({ id: 'api', dir: 'apps/api' }),
          nextAppRole({ id: 'web', dir: 'apps/web' }),
        ],
      },
      project: {
        branch: 'main',
        sshHost: 'prod.example.invalid',
        repositoryRoot: '/srv/app/repo.git',
        stateDirectories: ['logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
    });
    const commands = made.project.componentCommands;
    if (!commands) throw new Error('a managed application declares its commands');
    const plan = planComponentRelease({
      graph: made.componentGraph,
      gateDefinitions: commands.gates,
      buildDefinitions: commands.builds,
      changedPaths: ['apps/api/src/index.ts'],
    });
    expect(plan.components).toEqual(['api']);

    const evidence = await executeReleaseGates({
      project: made.project,
      projectRoot: root,
      plan,
    });

    const counts: Record<string, number> = {};
    for (const line of (await readFile(log, 'utf8')).trim().split('\n'))
      counts[line] = (counts[line] ?? 0) + 1;
    expect(counts).toEqual({
      'api-check': 1,
      'api-test': 1,
      'app-check': 1,
      'app-lifecycle': 1,
      'app-test': 1,
    });
    expect([...evidence.gates].sort()).toEqual([
      'api-check',
      'api-test',
      'app-check',
      'app-lifecycle',
      'app-test',
    ]);
  }, 120_000);
});
