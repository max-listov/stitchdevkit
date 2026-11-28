import { describe, expect, test } from 'bun:test';
import type { z } from 'zod';
import {
  ComponentGraphSchema,
  orderReleaseGates,
  planComponentRelease,
  type ReleaseGateDefinitionSchema,
} from '../src/plan/component-plan.ts';
import { ComponentReleasePlanSchema } from '../src/plan/component-plan-contract.ts';

type ReleaseGateDefinition = z.infer<typeof ReleaseGateDefinitionSchema>;

const graph = ComponentGraphSchema.parse({
  schemaVersion: 2,
  databaseInputs: ['db/**'],
  ignoredPaths: ['docs/**'],
  universalGates: ['quality'],
  universalProbes: ['health'],
  components: [
    {
      id: 'shared',
      inputs: ['packages/shared/**'],
      dependencies: [],
      gates: ['shared-test'],
      builds: [],
      outputs: [],
      processes: [],
      probes: [],
    },
    {
      id: 'backend',
      inputs: ['packages/backend/**'],
      dependencies: ['shared'],
      gates: ['backend-test'],
      builds: ['backend-build'],
      outputs: ['dist/backend'],
      processes: ['backend'],
      probes: ['backend-ready'],
    },
    {
      id: 'frontend',
      inputs: ['packages/frontend/**'],
      dependencies: ['shared'],
      gates: ['frontend-test'],
      builds: ['frontend-build'],
      outputs: ['dist/frontend'],
      processes: ['frontend'],
      probes: ['frontend-ready'],
    },
  ],
});

const gateDefinitions: Record<string, ReleaseGateDefinition> = {
  quality: { phase: 'validate', dependsOn: [] },
  'shared-test': { phase: 'validate', dependsOn: [] },
  'backend-test': { phase: 'validate', dependsOn: [] },
  'frontend-test': { phase: 'validate', dependsOn: [] },
};

describe('component release planning', () => {
  /*
   * Release metadata stays out of the runtime only while no component reads it. A caller that
   * hands a path a component declares in `runtimeInputs` gets that component published, as with
   * a control-plane path, and a plan with no metadata carries no field for it.
   */
  test("release metadata a component reads is that component's input", () => {
    const reading = ComponentGraphSchema.parse({
      ...graph,
      components: graph.components.map((one) =>
        one.id === 'backend' ? { ...one, runtimeInputs: ['CHANGELOG.md'] } : one,
      ),
    });
    const plan = (input: { graph: typeof graph; changedPaths: string[] }) =>
      planComponentRelease({
        ...input,
        gateDefinitions,
        releaseMetadataPaths: ['CHANGELOG.md'],
      });
    const ignored = plan({
      graph,
      changedPaths: ['CHANGELOG.md', 'packages/frontend/a.ts'],
    });
    expect(ignored.components).toEqual(['frontend']);
    expect(ignored.releaseMetadataPaths).toEqual(['CHANGELOG.md']);
    expect(plan({ graph: reading, changedPaths: ['CHANGELOG.md'] }).kind).toBe('full');
    expect(
      Object.hasOwn(
        planComponentRelease({
          graph,
          gateDefinitions,
          changedPaths: ['packages/frontend/a.ts'],
        }),
        'releaseMetadataPaths',
      ),
    ).toBe(false);
  });

  test('backend-only skips frontend build but keeps universal probes', () => {
    const plan = planComponentRelease({
      graph,
      gateDefinitions,
      changedPaths: ['packages/backend/src/a.ts'],
    });
    expect(plan.kind).toBe('selective');
    expect(plan.components).toEqual(['backend']);
    expect(plan.builds).toEqual(['backend-build']);
    expect(plan.probes).toEqual(['backend-ready', 'health']);
    expect(plan.processes).toEqual(['backend']);
    expect(plan.databaseImpact).toBeFalse();
    expect(plan.processOutputs).toEqual({
      backend: ['dist/backend'],
      frontend: ['dist/frontend'],
    });
  });

  test('seals database impact only for classified or unknown paths', () => {
    expect(
      planComponentRelease({ graph, gateDefinitions, changedPaths: ['db/schema.prisma'] })
        .databaseImpact,
    ).toBeTrue();
    expect(
      planComponentRelease({ graph, gateDefinitions, changedPaths: ['mystery.sql'] })
        .databaseImpact,
    ).toBeTrue();
  });

  test('shared and unknown changes fail closed to full', () => {
    expect(
      planComponentRelease({
        graph,
        gateDefinitions,
        changedPaths: ['packages/shared/src/a.ts'],
      }).components,
    ).toEqual(['backend', 'frontend']);
    expect(
      planComponentRelease({ graph, gateDefinitions, changedPaths: ['mystery.txt'] })
        .kind,
    ).toBe('full');
  });

  test('ignored docs are no-op and force-full is explicit', () => {
    expect(
      planComponentRelease({ graph, gateDefinitions, changedPaths: ['docs/a.md'] }).kind,
    ).toBe('no-op');
    expect(
      planComponentRelease({
        graph,
        gateDefinitions,
        changedPaths: ['docs/a.md'],
        forceFull: true,
      }).kind,
    ).toBe('full');
  });

  /**
   * A commit that changes only how the release is configured used to publish
   * without running anything.
   *
   * Control-plane paths are subtracted from runtime impact because they change
   * no serving byte, and that was read as though it also meant they change
   * nothing worth verifying. The planner is right to call this no runtime
   * impact — nothing needs activating. What was wrong sat one layer out, where
   * a no-op was published without a gate; `resolveDeploymentPlan` escalates it
   * now, the same way it already escalated a no-op for a project with external
   * build inputs.
   */
  test('a control-plane-only commit has no runtime impact and says so', () => {
    const plan = planComponentRelease({
      graph,
      gateDefinitions,
      changedPaths: ['scripts/release/project-config.ts'],
      controlPlanePaths: ['scripts/release/project-config.ts'],
    });

    expect(plan.kind).toBe('no-op');
    /* The classification survives into the plan, which is what the escalation reads. */
    expect(plan.controlPlanePaths).toEqual(['scripts/release/project-config.ts']);
    expect(plan.changedPaths).toEqual(['scripts/release/project-config.ts']);
  });

  test('an adoption-only commit carries its classification the same way', () => {
    const plan = planComponentRelease({
      graph,
      gateDefinitions,
      changedPaths: ['.devkit/dependencies.json'],
      adoptionPaths: ['.devkit/dependencies.json'],
    });

    expect(plan.kind).toBe('no-op');
    expect(plan.adoptionPaths).toEqual(['.devkit/dependencies.json']);
  });

  /* A commit that changed nothing classified carries nothing to escalate on. */
  test('an ignored-only commit leaves both classifications empty', () => {
    const plan = planComponentRelease({
      graph,
      gateDefinitions,
      changedPaths: ['docs/a.md'],
    });

    expect(plan.kind).toBe('no-op');
    expect({
      control: plan.controlPlanePaths,
      adoption: plan.adoptionPaths,
      changed: plan.changedPaths,
    }).toEqual({ control: [], adoption: [], changed: [] });
  });

  test('rejects stale plan schemas and duplicate process ownership', () => {
    const plan = planComponentRelease({
      graph,
      gateDefinitions,
      changedPaths: ['packages/backend/src/a.ts'],
    });
    expect(
      ComponentReleasePlanSchema.safeParse({ ...plan, schemaVersion: 3 }).success,
    ).toBeFalse();
    expect(() =>
      ComponentGraphSchema.parse({
        ...graph,
        components: graph.components.map((component) => ({
          ...component,
          processes: component.id === 'shared' ? ['backend'] : component.processes,
        })),
      }),
    ).toThrow('already owned');
  });

  test('orders gate dependencies deterministically and includes prerequisites', () => {
    const definitions: Record<string, ReleaseGateDefinition> = {
      'backend-check': { phase: 'validate', dependsOn: ['shared-check'] },
      'db-generate': { phase: 'prepare', dependsOn: [] },
      'db-check': { phase: 'validate', dependsOn: ['db-generate'] },
      'frontend-check': { phase: 'validate', dependsOn: ['shared-check'] },
      'shared-check': { phase: 'validate', dependsOn: ['db-check'] },
    };
    expect(
      orderReleaseGates(['frontend-check', 'backend-check', 'db-check'], definitions),
    ).toEqual([
      'db-generate',
      'db-check',
      'shared-check',
      'backend-check',
      'frontend-check',
    ]);
  });

  test('rejects unknown, cyclic and phase-inverted gate dependencies', () => {
    expect(() =>
      orderReleaseGates(['check'], {
        check: { phase: 'validate', dependsOn: ['missing'] },
      }),
    ).toThrow('Unknown gate dependency');
    expect(() =>
      orderReleaseGates(['left'], {
        left: { phase: 'validate', dependsOn: ['right'] },
        right: { phase: 'validate', dependsOn: ['left'] },
      }),
    ).toThrow('Gate dependency cycle');
    expect(() =>
      orderReleaseGates(['prepare'], {
        prepare: { phase: 'prepare', dependsOn: ['validate'] },
        validate: { phase: 'validate', dependsOn: [] },
      }),
    ).toThrow('Gate phase dependency is inverted');
  });
});
