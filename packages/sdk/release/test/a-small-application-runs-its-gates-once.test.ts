import { describe, expect, test } from 'bun:test';
import { ManagedApplicationRuntimeDeclarationSchema } from '../src/contract/managed-application-runtime.ts';
import { DEFAULT_SYSTEMD_START_LIMIT } from '../src/contract/systemd-policy.ts';
import { defineManagedApplicationRelease } from '../src/managed-application/managed-application-release.ts';
import type { ManagedApplicationReleaseDeclaration } from '../src/managed-application/managed-application-release-schema.ts';
import { createManagedApplicationRuntimeComponentPreset } from '../src/managed-application/managed-application-runtime-preset.ts';
import { sourceGateDependencyProblems } from '../src/plan/component-plan.ts';
import { createReleaseFixture } from './project-fixture.ts';

/*
 * A small application's release was mostly its own gates, run twice: once by the
 * operator before the deploy and again on the node, queued behind the node's
 * single build slot (28–38 s of a 39–58 s node run). A gate whose verdict depends
 * only on the committed tree can run once, in a fresh exact-SHA clone, while the
 * node prepares. The preset now lets an application say so, and a configuration
 * that splits a gate from its dependency across the two places is refused.
 */

function declaration(gateExecution?: 'source' | 'target') {
  return ManagedApplicationRuntimeDeclarationSchema.parse({
    schema: 'managed-application-runtime-declaration/v1',
    applicationId: 'fixture-app',
    componentId: 'fixture-app',
    processName: 'fixture-app',
    packageRoot: '.',
    entrypoint: 'dist/index.js',
    artifactPaths: ['dist'],
    inputs: ['src/**'],
    runtime: { mode: 'systemd', targetId: 'fixture-app' },
    scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
    readinessProbeId: 'fixture-app-readiness',
    shutdown: { gracePeriodMs: 30_000, forceTimeoutMs: 5_000 },
    ...(gateExecution === undefined ? {} : { gateExecution }),
  });
}

const GATES = ['fixture-app-check', 'fixture-app-lifecycle', 'fixture-app-test'];

describe('a small application runs its gates once', () => {
  test('declared source execution reaches every gate of the preset', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(declaration('source'));
    for (const id of GATES) expect(preset.commands.gates[id]?.execution).toBe('source');
    /* A build is never moved: its output is what the node seals and runs. */
    expect(preset.commands.builds['fixture-app-build']).not.toHaveProperty('execution');
  });

  test('an application that declares nothing keeps its gates on the node', () => {
    const preset = createManagedApplicationRuntimeComponentPreset(declaration());
    for (const id of GATES) expect(preset.commands.gates[id]?.execution).toBeUndefined();
  });

  test('a source gate that depends on a target gate is refused by name', () => {
    expect(
      sourceGateDependencyProblems({
        generate: { dependsOn: [] },
        typecheck: { execution: 'source', dependsOn: ['generate'] },
      }),
    ).toEqual([
      'source gate typecheck depends on generate, which does not run on the source bench',
    ]);
  });

  test('negative control: source on source, and target on source, are both fine', () => {
    expect(
      sourceGateDependencyProblems({
        generate: { execution: 'source', dependsOn: [] },
        typecheck: { execution: 'source', dependsOn: ['generate'] },
        preflight: { dependsOn: ['generate'] },
      }),
    ).toEqual([]);
  });

  test('the release a managed application defines carries the declaration to its gates', async () => {
    const fixture = await createReleaseFixture();
    const application: ManagedApplicationReleaseDeclaration = {
      schema: 'managed-application-release/v1',
      id: 'small-worker',
      packageRoot: '.',
      entrypoint: 'build-output',
      inputs: ['scripts/**'],
      databaseInputs: ['migrations/**'],
      outputs: ['build-output'],
      scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle', build: 'build' },
      gateExecution: 'source',
      resourceBudget: { memoryMb: 256, cpuPercent: 50 },
      stateRootEnvironment: [],
      shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
      routes: [],
      roles: [],
      runtime: {
        mode: 'systemd',
        runtimeRoot: fixture.runtimeRoot,
        environmentFile: fixture.environmentFile,
        unit: 'small-worker.service',
        launcher: '/usr/bin/bun',
        args: [],
        user: 'example',
        group: 'example',
        policy: {
          memoryHigh: 'memory-max',
          memorySwap: 'disabled',
          tasksMax: 128,
          oomPolicy: 'stop',
          killMode: 'control-group',
          restart: { condition: 'always', delayMs: 2_000 },
          startLimit: DEFAULT_SYSTEMD_START_LIMIT,
        },
        nodeSockets: [],
        nodeDirectories: [],
        wireServices: [],
        probe: { kind: 'application-state', timeoutMs: 1_000 },
      },
    };
    const release = defineManagedApplicationRelease({
      application,
      project: {
        ...fixture.project,
        /* A managed unit merges the streams, so the signal names the merged file. */
        runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
      },
      observation: { deploymentId: 'primary', environment: 'production' },
      readiness: { async verify() {} },
    });
    const gates = release.project.componentCommands?.gates ?? {};
    for (const id of [
      'small-worker-check',
      'small-worker-lifecycle',
      'small-worker-test',
    ])
      expect(gates[id]?.execution).toBe('source');
  });
});
