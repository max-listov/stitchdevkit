import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { defineReleaseDeployConfig } from '../src/contract/deploy-config.ts';
import {
  adoptManagedApplicationRelease,
  type DefineManagedApplicationReleaseInput,
  defineManagedApplicationRelease,
} from '../src/managed-application/managed-application-release.ts';
import { planComponentRelease } from '../src/plan/component-plan.ts';

/*
 * An application with an API and a static bundle used to keep a build nobody planned: the
 * passport asked for `<id>-build` and for every artifact among the outputs of the one process, so
 * the bundle was an output of the API and an interface change restarted the API. A part is now a
 * component of its own that no process runs.
 */

const tempRoot = temporaryRoots();

function application(
  overrides: Partial<DefineManagedApplicationReleaseInput['application']> = {},
): DefineManagedApplicationReleaseInput['application'] {
  return {
    id: 'parts-app',
    entrypoint: 'packages/backend/dist/index.js',
    inputs: ['packages/backend/**', 'packages/shared/**', 'package.json', 'bun.lock'],
    outputs: ['packages/backend/dist'],
    scripts: {
      check: 'check',
      test: 'test',
      lifecycle: 'lifecycle',
      build: 'build:backend',
    },
    runtime: {
      mode: 'systemd',
      runtimeRoot: '/srv/parts-app',
      environmentFile: '/etc/parts-app/env',
      unit: 'parts-app.service',
      launcher: '/usr/local/bin/bun',
      user: 'app',
      group: 'app',
      probe: { kind: 'application-state', timeoutMs: 30_000 },
    },
    resourceBudget: { memoryMb: 200, cpuPercent: 100 },
    stateExporter: 'stitchkit-application-snapshot/v1',
    parts: [
      {
        id: 'app',
        inputs: ['packages/app/**'],
        outputs: ['packages/app/dist'],
        scripts: { build: 'build:app', check: 'check:app' },
      },
    ],
    ...overrides,
  };
}

function release(
  overrides: Partial<DefineManagedApplicationReleaseInput['application']> = {},
) {
  return defineManagedApplicationRelease({
    application: application(overrides),
    project: {
      productRelease: {
        unit: {
          shippingPaths: ['packages', 'package.json', 'bun.lock'],
          versionStrategy: { kind: 'calendar', timeZone: 'UTC' },
        },
      },
      branch: 'main',
      sshHost: 'release-host',
      stateDirectories: ['data', 'logs', 'runtime'],
      runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
    },
  });
}

function plan(changedPaths: string[], made = release()) {
  const commands = made.project.componentCommands;
  if (!commands) throw new Error('a managed application declares its commands');
  return planComponentRelease({
    graph: made.componentGraph,
    gateDefinitions: commands.gates,
    buildDefinitions: commands.builds,
    changedPaths,
  });
}

describe('a managed application releases its parts', () => {
  test('a part is a component no process runs, and the process ships only its own outputs', () => {
    const made = release();
    expect(made.componentGraph.components.map((one) => one.id)).toEqual([
      'parts-app',
      'app',
    ]);
    const part = made.componentGraph.components[1];
    expect(part).toMatchObject({
      outputs: ['packages/app/dist'],
      processes: [],
      builds: ['app-build'],
      gates: ['app-check'],
    });
    expect(Object.keys(made.project.componentCommands?.builds ?? {}).sort()).toEqual([
      'app-build',
      'parts-app-build',
    ]);
    expect(made.project.componentCommands?.builds['parts-app-build']?.args).toEqual([
      'run',
      'build:backend',
    ]);
    for (const process of made.project.processes)
      expect(process.outputs).toEqual(['packages/backend/dist']);
    /* The deploy config takes the graph as it is: no second declaration beside it. */
    expect(() =>
      defineReleaseDeployConfig({
        project: made.project,
        projectRoot: '/srv/checkout',
        artifactRoot: '/srv/checkout/.release-artifacts',
        runnerEntrypoint: '/srv/checkout/scripts/release/runner.ts',
        componentGraph: made.componentGraph,
      }),
    ).not.toThrow();
  });

  test('an interface change builds the part alone and restarts no process', () => {
    const selective = plan(['packages/app/src/page.tsx']);
    expect(selective.components).toEqual(['app']);
    expect(selective.builds).toEqual(['app-build']);
    expect(selective.processes).toEqual([]);
    /* Positive control: a server change restarts the server and leaves the bundle as it is. */
    const server = plan(['packages/backend/src/index.ts']);
    expect(server.components).toEqual(['parts-app']);
    expect(server.processes).toEqual(['parts-app']);
  });

  test('a part the application depends on selects it and builds first', () => {
    const made = release({
      inputs: ['packages/backend/**', 'package.json', 'bun.lock'],
      dependencies: ['shared'],
      parts: [
        {
          id: 'shared',
          inputs: ['packages/shared/**'],
          outputs: ['packages/shared/dist'],
          scripts: { build: 'build:shared' },
        },
        {
          id: 'app',
          inputs: ['packages/app/**'],
          dependencies: ['shared'],
          outputs: ['packages/app/dist'],
          scripts: { build: 'build:app' },
        },
      ],
    });
    expect(made.project.componentCommands?.builds['parts-app-build']?.dependsOn).toEqual([
      'shared-build',
    ]);
    expect(made.project.componentCommands?.builds['app-build']?.dependsOn).toEqual([
      'shared-build',
    ]);
    const shared = plan(['packages/shared/src/types.ts'], made);
    expect(shared.components).toEqual(['app', 'parts-app', 'shared']);
    expect(shared.processes).toEqual(['parts-app']);
  });

  test('a part that cannot mean one thing is refused by name', () => {
    const refusal = (
      overrides: Partial<DefineManagedApplicationReleaseInput['application']>,
    ) => {
      try {
        release(overrides);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error('expected a refusal');
    };
    const part = {
      id: 'app',
      inputs: ['packages/app/**'],
      outputs: ['packages/app/dist'],
      scripts: { build: 'build:app' },
    };
    expect(refusal({ parts: [{ ...part, id: 'parts-app' }] })).toContain(
      'managed application part id is not unique: parts-app',
    );
    expect(
      refusal({ parts: [{ ...part, outputs: ['packages/backend/dist/assets'] }] }),
    ).toContain(
      'managed application part app output packages/backend/dist/assets overlaps packages/backend/dist of parts-app',
    );
    expect(refusal({ dependencies: ['nothing'] })).toContain(
      'managed application depends on an undeclared part: nothing',
    );
    expect(refusal({ parts: [{ ...part, dependencies: ['nothing'] }] })).toContain(
      'managed application part app depends on an undeclared part: nothing',
    );
  });

  test('adoption checks the scripts of every part', async () => {
    const root = await tempRoot('managed-parts-');
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    const scripts = {
      check: 'true',
      test: 'true',
      lifecycle: 'true',
      'build:backend': 'true',
      'build:app': 'true',
    };
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts }));
    await expect(
      adoptManagedApplicationRelease({ release: release(), projectRoot: root }),
    ).rejects.toThrow('Managed application runtime package script is missing: check:app');
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { ...scripts, 'check:app': 'true' } }),
    );
    expect(
      (await adoptManagedApplicationRelease({ release: release(), projectRoot: root }))
        .componentId,
    ).toBe('parts-app');
  });
});
