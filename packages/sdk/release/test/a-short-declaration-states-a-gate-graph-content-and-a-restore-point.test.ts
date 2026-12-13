import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { bunApi, defineApp, nextApp, prisma } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import type { ReleaseContentCapability } from '../src/contract/adapters.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import { adoptManagedApplicationRelease } from '../src/managed-application/managed-application-adopt.ts';
import { batchReleaseGates } from '../src/plan/component-plan.ts';

const tempRoot = temporaryRoots();

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** A workspace of two served packages and a database package that only checks. */
async function workspace(): Promise<string> {
  const root = await tempRoot('define-app-graph-');
  await writeFile(path.join(root, 'bun.lock'), '{}\n');
  await writeJson(path.join(root, 'package.json'), {
    name: 'sample',
    version: '2026.12.12.1',
    private: true,
    workspaces: ['packages/*'],
    scripts: {
      check: 'true',
      test: 'true',
      lint: 'true',
      'install:boundaries': 'true',
      'db:generate': 'true',
      'db:deploy': 'true',
      'db:restore-point': 'true',
      'release:env': 'true',
      'integrity:grants': 'true',
    },
  });
  await writeJson(path.join(root, 'packages/db/package.json'), {
    name: '@sample/db',
    scripts: { check: 'true' },
  });
  await mkdir(path.join(root, 'packages/db/prisma'), { recursive: true });
  await writeFile(path.join(root, 'packages/db/prisma/schema.prisma'), '\n');
  await writeJson(path.join(root, 'packages/api/package.json'), {
    name: '@sample/api',
    scripts: { build: 'true', check: 'true' },
  });
  await writeJson(path.join(root, 'packages/web/package.json'), {
    name: '@sample/web',
    scripts: { build: 'true', check: 'true' },
  });
  await writeJson(path.join(root, '.passport.json'), {
    schemaVersion: 1,
    identity: { project: 'sample', repositoryId: 'example/sample' },
  });
  return root;
}

const content: ReleaseContentCapability = {
  id: 'lessons',
  components: ['web'],
  overwriteScopes: ['lessons'],
  inspect: async () => ({
    desiredFingerprint: 'a',
    currentFingerprint: 'a',
    changes: [],
    requiredOverwriteScopes: [],
  }),
  backup: async () => ({ id: 'backup', digest: 'digest' }),
  apply: async () => {},
};

function graphApp(overrides: Partial<Parameters<typeof defineApp>[0]> = {}) {
  return defineApp({
    id: 'sample',
    roles: {
      api: bunApi({
        dir: 'packages/api',
        resourceLimits: { builds: { memoryMb: 1024 } },
      }),
      web: nextApp({
        dir: 'packages/web',
        resourceLimits: { builds: { memoryMb: 4608 } },
      }),
    },
    generate: { script: 'db:generate', memoryMb: 1536 },
    migrate: prisma({ dir: 'packages/db', ordering: 'migrate-before-build' }),
    install: { script: 'install:boundaries', memoryMb: 2048 },
    preflight: 'release:env',
    restorePoint: 'db:restore-point',
    content,
    caches: {
      prepare: {
        id: 'dependencies',
        keyFiles: ['bun.lock', 'package.json'],
        candidatePaths: ['node_modules'],
        statePath: 'build-cache/prepare',
        minimumColdPreparationDurationMs: 5000,
      },
      builds: [
        {
          id: 'web-next',
          candidatePath: 'packages/web/.next/cache',
          statePath: 'build-cache/web-next',
          restore: 'nearest',
          keyFiles: ['package.json', 'bun.lock'],
        },
      ],
    },
    gates: {
      graph: {
        lint: { script: 'lint', memoryMb: 1536 },
        'db-check': { script: 'check', dir: 'packages/db', memoryMb: 1536 },
        grants: {
          script: 'integrity:grants',
          reads: ['database'],
          dependsOn: ['db-check'],
          memoryMb: 512,
        },
      },
    },
    ...overrides,
  });
}

describe('a short declaration states what the full one stated by hand', () => {
  test('a graph orders root, part and role gates without repeating their commands', async () => {
    const root = await workspace();
    await writeJson(path.join(root, 'packages/api/package.json'), {
      name: '@sample/api',
      scripts: { build: 'true', check: 'true', test: 'true' },
    });
    const app = graphApp({
      parts: { db: { dir: 'packages/db' } },
      gates: {
        perRole: ['check'],
        source: true,
        graph: {
          'sample-check': { script: 'lint' },
          'api-check': { dependsOn: ['db-check'] },
          'sample-test': {
            reads: ['database'],
            dependsOn: ['api-check', 'web-check'],
            memoryMb: 2048,
          },
          grants: {
            script: 'integrity:grants',
            reads: ['database'],
            dependsOn: ['sample-test'],
          },
        },
      },
      migrate: prisma({ dir: 'packages/db', inputs: ['bun.lock', 'packages/db/**'] }),
    });
    const release = await expandApp(app, root);
    const { project, componentGraph } = release;
    const gates = project.componentCommands?.gates ?? {};
    expect(project.managedApplicationRuntime?.scripts).toEqual({
      check: 'lint',
      test: 'test',
    });
    expect(componentGraph.universalGates).toEqual([
      'grants',
      'sample-check',
      'sample-test',
    ]);
    expect(componentGraph.databaseInputs).toEqual(['bun.lock', 'packages/db/**']);
    expect(componentGraph.components.map(({ id, gates }) => [id, gates])).toEqual([
      ['api', ['api-check']],
      ['web', ['web-check']],
      ['db', ['db-check']],
    ]);
    expect(gates['sample-check']).toMatchObject({
      args: ['run', 'lint'],
      execution: 'source',
    });
    expect(gates['db-check']?.execution).toBe('source');
    expect(gates['sample-test']).toMatchObject({
      args: ['run', 'test'],
      reads: ['database'],
      execution: 'target',
      dependsOn: ['api-check', 'web-check'],
      buildResourceLimits: { memoryMb: 2048 },
    });
    expect(gates['api-check']).toMatchObject({
      args: ['run', 'check'],
      cwd: 'packages/api',
      execution: 'source',
      dependsOn: ['db-check'],
    });
    expect(Object.keys(gates)).toHaveLength(6);
    expect(batchReleaseGates(componentGraph.universalGates, gates)).toEqual([
      ['db-check', 'sample-check', 'web-check'],
      ['api-check'],
      ['sample-test'],
      ['grants'],
    ]);
    expect(
      (await adoptManagedApplicationRelease({ release, projectRoot: root }))
        .verifiedScripts,
    ).toEqual(['lint', 'test']);
    const deployed = defineReleaseDeployConfig({
      project,
      componentGraph,
      projectRoot: root,
      artifactRoot: path.join(root, '.release-artifacts'),
      runnerEntrypoint: path.join(root, 'runner.ts'),
    });
    expect(deployed.componentGraph?.universalGates).toEqual(
      componentGraph.universalGates,
    );
  });

  test('a graph cannot repeat a command, steal a role gate or silently drop a missing edge', async () => {
    const root = await workspace();
    const expand = (gates: Parameters<typeof defineApp>[0]['gates']) =>
      expandApp(graphApp({ gates }), root);
    await expect(expand({ graph: { tests: { script: 'test' } } })).rejects.toThrow(
      'Component gates sample-test and tests run the same command',
    );
    await expect(expand({ graph: { 'api-check': { script: 'lint' } } })).rejects.toThrow(
      'gates.graph.api-check already runs check in packages/api',
    );
    await expect(
      expand({ graph: { 'web-check': { dir: 'packages/api' } } }),
    ).rejects.toThrow('gates.graph.web-check already runs check in packages/web');
    await expect(
      expand({ graph: { 'unknown-test': { memoryMb: 1024 } } }),
    ).rejects.toThrow(
      'gates.graph.unknown-test does not name a derived gate and needs a script',
    );
    await expect(
      expand({ graph: { 'sample-check': { script: 'missing' } } }),
    ).rejects.toThrow('package.json has no "missing" script');
    await expect(
      expand({ perRole: false, graph: { 'sample-test': { dependsOn: ['api-check'] } } }),
    ).rejects.toThrow('gates.graph.sample-test depends on api-check');
    await expect(
      expand({
        graph: {
          'sample-test': { dependsOn: ['api-check'] },
          'api-check': { dependsOn: ['sample-test'] },
        },
      }),
    ).rejects.toThrow(/cycle/i);
  });

  test('the gate graph becomes gates with their package, order, reads and memory', async () => {
    const root = await workspace();
    const { project } = await expandApp(graphApp(), root);
    const gates = project.componentCommands?.gates ?? {};
    expect(gates.lint).toMatchObject({
      args: ['run', 'lint'],
      phase: 'validate',
      dependsOn: [],
      buildResourceLimits: { memoryMb: 1536 },
    });
    expect(gates['db-check']).toMatchObject({
      args: ['run', 'check'],
      cwd: 'packages/db',
      buildResourceLimits: { memoryMb: 1536 },
    });
    expect(gates.grants).toMatchObject({
      args: ['run', 'integrity:grants'],
      dependsOn: ['db-check'],
      reads: ['database'],
      buildResourceLimits: { memoryMb: 512 },
    });
  });

  test('commands, restore point, content, caches and migration order reach the project', async () => {
    const root = await workspace();
    const { project } = await expandApp(graphApp(), root);
    expect(project.commands.generate).toEqual({
      executable: 'bun',
      args: ['run', 'db:generate'],
      buildResourceLimits: { memoryMb: 1536 },
    });
    expect(project.commands.install).toEqual({
      executable: 'bun',
      args: ['run', 'install:boundaries'],
      buildResourceLimits: { memoryMb: 2048 },
    });
    expect(project.commands.preflight).toEqual({
      executable: 'bun',
      args: ['run', 'release:env'],
    });
    expect(project.restorePoint).toEqual({
      executable: 'bun',
      args: ['run', 'db:restore-point'],
    });
    expect(project.content).toBe(content);
    expect(project.prepareCache?.id).toBe('dependencies');
    expect(project.buildCaches.map((cache) => cache.id)).toEqual(['web-next']);
    expect(project.database?.ordering).toBe('migrate-before-build');
  });

  test("a role's own memory admits its build", async () => {
    const root = await workspace();
    const { project } = await expandApp(graphApp(), root);
    const builds = Object.values(project.componentCommands?.builds ?? {});
    const memory = builds.map((build) => [
      build.cwd,
      build.buildResourceLimits?.memoryMb,
    ]);
    expect(memory).toContainEqual(['packages/api', 1024]);
    expect(memory).toContainEqual(['packages/web', 4608]);
  });

  test('a graph gate that names a script its package lacks is refused by name', async () => {
    const root = await workspace();
    const app = graphApp({
      gates: { graph: { 'db-test': { script: 'test', dir: 'packages/db' } } },
    });
    await expect(expandApp(app, root)).rejects.toThrow(
      'packages/db/package.json has no "test" script',
    );
  });

  test('a graph gate that depends on an undeclared gate is refused by name', async () => {
    const root = await workspace();
    const app = graphApp({
      gates: { graph: { lint: { script: 'lint', dependsOn: ['typecheck'] } } },
    });
    await expect(expandApp(app, root)).rejects.toThrow(
      'gates.graph.lint depends on typecheck, which the graph does not declare',
    );
  });

  test('without the new fields the expansion keeps its defaults', async () => {
    const root = await workspace();
    const app = defineApp({
      id: 'sample',
      roles: {
        api: bunApi({ dir: 'packages/api' }),
        web: nextApp({ dir: 'packages/web' }),
      },
    });
    const { project } = await expandApp(app, root);
    expect(project.restorePoint).toBeUndefined();
    expect(project.content).toBeUndefined();
    expect(project.prepareCache).toBeUndefined();
    expect(project.buildCaches).toEqual([]);
    expect(project.commands.preflight).toBeUndefined();
    expect(project.commands.install).toMatchObject({
      args: ['run', 'install:boundaries'],
    });
  });
});

describe('a workspace package no process runs is a part', () => {
  async function partsWorkspace(): Promise<string> {
    const root = await workspace();
    await writeJson(path.join(root, 'packages/api/package.json'), {
      name: '@sample/api',
      dependencies: { '@sample/db': 'workspace:*' },
      scripts: { build: 'true', check: 'true' },
    });
    return root;
  }

  test('a role depends on the part its package depends on, and builds without waiting for it', async () => {
    const root = await partsWorkspace();
    const app = defineApp({
      id: 'sample',
      roles: {
        api: bunApi({ dir: 'packages/api' }),
        web: nextApp({ dir: 'packages/web' }),
      },
      parts: {
        db: { dir: 'packages/db', resourceLimits: { gates: { memoryMb: 1536 } } },
      },
    });
    const { project, componentGraph } = await expandApp(app, root);
    const db = componentGraph.components.find((component) => component.id === 'db');
    expect(db).toMatchObject({ builds: [], outputs: [], gates: ['db-check'] });
    expect(project.componentCommands?.gates['db-check']).toMatchObject({
      args: ['run', 'check'],
      cwd: 'packages/db',
      buildResourceLimits: { memoryMb: 1536 },
    });
    const api = componentGraph.components.find((component) => component.id === 'api');
    expect(api?.dependencies).toEqual(['db']);
    expect(api?.inputs).not.toContain('packages/db/**');
    expect(project.componentCommands?.builds['api-build']?.dependsOn).toEqual([]);
  });

  test("a part's own dependsOn replaces the dependencies its package names", async () => {
    const root = await partsWorkspace();
    await writeJson(path.join(root, 'packages/shared/package.json'), {
      name: '@sample/shared',
      dependencies: { '@sample/db': 'workspace:*' },
      scripts: { check: 'true' },
    });
    await writeJson(path.join(root, 'packages/db/package.json'), {
      name: '@sample/db',
      dependencies: { '@sample/shared': 'workspace:*' },
      scripts: { check: 'true' },
    });
    const parts = {
      db: { dir: 'packages/db' },
      shared: { dir: 'packages/shared' },
    };
    const roles = { api: bunApi({ dir: 'packages/api' }) };
    await expect(
      expandApp(defineApp({ id: 'sample', roles, parts }), root),
    ).rejects.toThrow('cycle');
    const { componentGraph } = await expandApp(
      defineApp({
        id: 'sample',
        roles,
        parts: { ...parts, db: { dir: 'packages/db', dependsOn: [] } },
      }),
      root,
    );
    const dependencies = Object.fromEntries(
      componentGraph.components.map((component) => [
        component.id,
        component.dependencies,
      ]),
    );
    expect(dependencies).toMatchObject({ db: [], shared: ['db'], api: ['db', 'shared'] });
  });

  test('a part runs the scripts it names, and a named script its package lacks is refused', async () => {
    const root = await partsWorkspace();
    await writeJson(path.join(root, 'packages/db/package.json'), {
      name: '@sample/db',
      scripts: { check: 'true', test: 'true', build: 'true' },
    });
    const roles = { api: bunApi({ dir: 'packages/api' }) };
    const { componentGraph } = await expandApp(
      defineApp({
        id: 'sample',
        roles,
        parts: { db: { dir: 'packages/db', runs: ['check'] } },
      }),
      root,
    );
    const db = componentGraph.components.find((component) => component.id === 'db');
    expect(db).toMatchObject({ gates: ['db-check'], builds: [], outputs: [] });
    await writeJson(path.join(root, 'packages/db/package.json'), {
      name: '@sample/db',
      scripts: { check: 'true' },
    });
    await expect(
      expandApp(
        defineApp({
          id: 'sample',
          roles,
          parts: { db: { dir: 'packages/db', runs: ['test'] } },
        }),
        root,
      ),
    ).rejects.toThrow(
      'packages/db/package.json has no "test" script, and part db runs it',
    );
  });

  test('a part whose package runs nothing is refused by name', async () => {
    const root = await partsWorkspace();
    await writeJson(path.join(root, 'packages/db/package.json'), { name: '@sample/db' });
    const app = defineApp({
      id: 'sample',
      roles: { api: bunApi({ dir: 'packages/api' }) },
      parts: { db: { dir: 'packages/db' } },
    });
    await expect(expandApp(app, root)).rejects.toThrow('part db is selected to run them');
  });
});
